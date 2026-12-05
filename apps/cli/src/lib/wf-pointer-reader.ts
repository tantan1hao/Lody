import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { parseCodexRow } from '../../../../packages/components/src/components/sessions/wf-native-session-live';

export type WfSessionPointer = {
  kind: 'wf-session-pointer';
  provider: 'codex' | 'grok' | 'cursor';
  nativePath: string;
  sessionId: string;
  cwd: string;
  cardId: string;
  status: 'running' | 'finished';
  materialized: boolean;
};

export type WfPointerEntry = {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolName: string | null;
};

export type WfPointerPageOptions = { limit?: number; cursor?: string | null };
export type WfPointerPage = {
  entries: WfPointerEntry[];
  nextCursor: string | null;
  // Last complete byte for the legacy JSONL growth reader.
  offset: number;
};

type NativeSource = Pick<WfSessionPointer, 'provider' | 'nativePath' | 'status'>;
type NativeRow = Record<string, unknown>;
type PositionedEntries = { position: number; entries: WfPointerEntry[] };

const BLOCK_SIZE = 64 * 1024;
const GROK_ARRAY_SCAN_BLOCK_SIZE = 1024 * 1024;
const DEFAULT_LIMIT = 40;

export function createWfSessionPointer(
  input: Omit<WfSessionPointer, 'kind' | 'materialized'>
): WfSessionPointer {
  const { provider, nativePath, sessionId, cwd, cardId, status } = input;
  const pointer: WfSessionPointer = {
    kind: 'wf-session-pointer',
    provider,
    nativePath,
    sessionId,
    cwd,
    cardId,
    status,
    materialized: false,
  };
  assertPointerSize(pointer);
  return pointer;
}

/** The reply handler supplies a durable, idempotent session upsert keyed by provider and native session ID. */
export async function materializePointerToSession(
  pointer: WfSessionPointer,
  persist: (pointer: WfSessionPointer & { materialized: true }) => void | Promise<void>
): Promise<WfSessionPointer> {
  if (pointer.materialized) return pointer;
  const next = { ...createWfSessionPointer(pointer), materialized: true } as const;
  await persist(next);
  return next;
}

function assertPointerSize(pointer: WfSessionPointer): void {
  if (Buffer.byteLength(JSON.stringify(pointer)) >= 1024) {
    throw new RangeError('WF session pointer must be smaller than 1 KiB');
  }
}

/** Returns the newest turns before the cursor, in chronological order. Paths are resolved by the local caller. */
export function readWfPointerPage(
  source: NativeSource,
  options: WfPointerPageOptions = {}
): WfPointerPage {
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError('Invalid WF pointer page limit');
  const format =
    source.provider === 'grok' && path.extname(source.nativePath) === '.json'
      ? 'grok-json'
      : source.provider;
  const [before, arrayStart] = parseCursor(format, options.cursor);
  if (format === 'cursor') {
    return readCursorPage(source.nativePath, before, limit);
  }

  const fd = fs.openSync(source.nativePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (before !== undefined && before > size) throw new RangeError('Stale WF pointer page cursor');
    if (format === 'grok-json') {
      const bounds =
        before === undefined || arrayStart === undefined
          ? findGrokArray(fd, size)
          : ([arrayStart, before] as const);
      if (!bounds) return { entries: [], nextCursor: null, offset: size };
      const [start, end] = bounds;
      const page = paginate(grokJsonRows(fd, start, end), limit, format);
      return {
        ...page,
        nextCursor: page.nextCursor && `${page.nextCursor}:${start}`,
        offset: size,
      };
    }

    const end = before ?? size;
    const state = { offset: end };
    const rows = reverseJsonLines(
      fd,
      0,
      end,
      before === undefined && source.status === 'running',
      state
    );
    const page = paginate(parseRows(rows, format), limit, format);
    return { ...page, offset: state.offset };
  } finally {
    fs.closeSync(fd);
  }
}

export function readWfJsonlGrowth(
  source: NativeSource & { provider: 'codex' | 'grok' },
  offset: number
): { offset: number; entries: WfPointerEntry[] } {
  const fd = fs.openSync(source.nativePath, 'r');
  try {
    const end = fs.fstatSync(fd).size;
    const state = { offset: end };
    const rows = reverseJsonLines(fd, offset, end, source.status === 'running', state);
    const entries = Array.from(parseRows(rows, source.provider))
      .reverse()
      .flatMap((row) => row.entries);
    return { offset: state.offset, entries };
  } finally {
    fs.closeSync(fd);
  }
}

function parseCursor(format: string, cursor: string | null | undefined): number[] {
  if (cursor == null) return [];
  const [prefix, ...parts] = cursor.split(':');
  const positions = parts.map(Number);
  if (
    prefix !== format ||
    parts.length !== (format === 'grok-json' ? 2 : 1) ||
    parts.some((part, index) => !/^\d+$/.test(part) || !Number.isSafeInteger(positions[index])) ||
    (positions[1] !== undefined && positions[0] !== undefined && positions[1] >= positions[0])
  ) {
    throw new RangeError('Invalid WF pointer page cursor');
  }
  return positions;
}

function paginate(rows: Iterable<PositionedEntries>, limit: number, format: string) {
  const groups: WfPointerEntry[][] = [];
  let oldestTurn: number | undefined;
  let turns = 0;
  for (const { position, entries } of rows) {
    // Any visible older row proves there is another page. The cursor excludes
    // the user row that began the last included turn.
    if (turns === limit) {
      return { entries: groups.reverse().flat(), nextCursor: `${format}:${oldestTurn}` };
    }
    groups.push(entries);
    if (entries.some((entry) => entry.role === 'user')) {
      turns += 1;
      oldestTurn = position;
    }
  }
  return { entries: groups.reverse().flat(), nextCursor: null };
}

function readBytes(fd: number, start: number, end: number): Buffer {
  const buffer = Buffer.allocUnsafe(end - start);
  let length = 0;
  while (length < buffer.length) {
    const read = fs.readSync(fd, buffer, length, buffer.length - length, start + length);
    if (read === 0) break;
    length += read;
  }
  return buffer.subarray(0, length);
}

function* reverseJsonLines(
  fd: number,
  start: number,
  end: number,
  ignoreIncomplete: boolean,
  state: { offset: number }
): Generator<[number, string]> {
  let fragments: Buffer[] = [];
  let first = true;
  for (let blockEnd = end; blockEnd > start; ) {
    const blockStart = Math.max(start, blockEnd - BLOCK_SIZE);
    const data = readBytes(fd, blockStart, blockEnd);
    let lineEnd = data.length;
    while (lineEnd > 0) {
      const newline = data.lastIndexOf(10, lineEnd - 1);
      const text = data.subarray(newline + 1, lineEnd);
      if (newline < 0 && blockStart > start) {
        if (!first || !ignoreIncomplete) fragments.push(text);
        break;
      }
      if ((!first || !ignoreIncomplete) && (text.length || fragments.length)) {
        const line = fragments.length
          ? Buffer.concat([text, ...fragments.reverse()]).toString('utf8')
          : text.toString('utf8');
        yield [blockStart + newline + 1, line];
      }
      if (first && ignoreIncomplete) state.offset = blockStart + newline + 1;
      first = false;
      fragments = [];
      lineEnd = newline;
    }
    blockEnd = blockStart;
  }
}

function* parseRows(rows: Iterable<[number, string]>, provider: 'codex' | 'grok') {
  for (const [position, text] of rows) {
    const entries = parseEntries(parseRecord(text), provider, position);
    if (entries.length) yield { position, entries };
  }
}

function findGrokArray(fd: number, size: number): [number, number] | undefined {
  const head = readBytes(fd, 0, Math.min(size, BLOCK_SIZE)).toString('latin1');
  const opening = head.search(/[^\s]/);
  if (head[opening] === '[') {
    const start = Math.max(0, size - BLOCK_SIZE);
    const tail = readBytes(fd, start, size).toString('latin1').trimEnd();
    if (tail.endsWith(']')) return [opening + 1, start + tail.length - 1];
  }

  // Wrapped JSON can have fields after the transcript array. Locate its
  // closing bracket once, then carry the byte bounds in the older-page cursor.
  let depth = 0;
  let quoteStart = -1;
  let trailingSlashes = 0;
  let key: unknown;
  let arrayDepth = 0;
  let arrayStart = 0;
  let lastCompleteRow = 0;
  for (let start = 0; start < size; start += GROK_ARRAY_SCAN_BLOCK_SIZE) {
    const end = Math.min(start + GROK_ARRAY_SCAN_BLOCK_SIZE, size);
    const bytes = readBytes(fd, start, end);
    for (let index = 0; index < bytes.length; index++) {
      if (quoteStart >= 0) {
        const quote = bytes.indexOf(0x22, index);
        if (quote < 0) break;
        let prior = quote - 1;
        while (bytes[prior] === 0x5c) prior--;
        const slashes = quote - prior - 1 + (prior < 0 ? trailingSlashes : 0);
        index = quote;
        if (slashes % 2 !== 0) continue;
        const position = start + quote;
        if (!arrayDepth && depth === 1) {
          key =
            position - quoteStart <= 80
              ? parseJson(readBytes(fd, quoteStart, position + 1).toString('utf8'))
              : undefined;
        }
        quoteStart = -1;
        continue;
      }
      const token = bytes[index];
      const position = start + index;
      if (token === 0x22) {
        quoteStart = position;
      } else if (token === 0x5b || token === 0x7b) {
        if (
          token === 0x5b &&
          (depth === 0 ||
            (depth === 1 &&
              (key === 'messages' ||
                key === 'history' ||
                key === 'chat_history' ||
                key === 'turns')))
        ) {
          arrayDepth = depth + 1;
          arrayStart = position + 1;
        }
        depth += 1;
      } else if (token === 0x5d || token === 0x7d) {
        if (token === 0x5d && arrayDepth && depth === arrayDepth) return [arrayStart, position];
        if (token === 0x7d && arrayDepth && depth === arrayDepth + 1) {
          lastCompleteRow = position + 1;
        }
        depth -= 1;
        if (depth === 1) key = undefined;
      }
    }
    let suffix = bytes.length;
    while (bytes[suffix - 1] === 0x5c) suffix--;
    trailingSlashes = bytes.length - suffix + (suffix === 0 ? trailingSlashes : 0);
  }
  return lastCompleteRow > arrayStart ? [arrayStart, lastCompleteRow] : undefined;
}

function* grokJsonRows(fd: number, start: number, end: number): Generator<PositionedEntries> {
  let depth = 0;
  let quoted = false;
  let rowEnd = -1;
  for (let blockEnd = end; blockEnd > start; ) {
    const blockStart = Math.max(start, blockEnd - BLOCK_SIZE);
    const bytes = readBytes(fd, blockStart, blockEnd);
    const symbols = Array.from(bytes.toString('latin1').matchAll(/["\[\]{}]/g)).reverse();
    for (const match of symbols) {
      const token = match[0];
      const position = blockStart + match.index;
      if (token === '"') {
        let prior = match.index - 1;
        while (bytes[prior] === 92) prior -= 1;
        let slashes = match.index - prior - 1;
        if (prior < 0) {
          let left = blockStart - 1;
          while (left >= start && readBytes(fd, left, left + 1)[0] === 92) {
            slashes += 1;
            left -= 1;
          }
        }
        if (slashes % 2 === 0) quoted = !quoted;
      } else if (!quoted) {
        if (token === '}' || token === ']') {
          if (depth === 0 && token === '}') rowEnd = position + 1;
          depth += 1;
        } else {
          depth -= 1;
          if (depth === 0 && rowEnd >= 0) {
            const entries = parseEntries(
              parseRecord(readBytes(fd, position, rowEnd).toString('utf8')),
              'grok',
              position
            );
            if (entries.length) yield { position, entries };
            rowEnd = -1;
          }
        }
      }
    }
    blockEnd = blockStart;
  }
}

function readCursorPage(
  nativePath: string,
  before: number | undefined,
  limit: number
): WfPointerPage {
  const db = new DatabaseSync(nativePath, { readOnly: true });
  try {
    db.exec('BEGIN');
    const meta = db
      .prepare(
        "SELECT json_extract(CAST(unhex(value) AS TEXT), '$.latestRootBlobId') AS root FROM meta WHERE key = '0'"
      )
      .get();
    if (!meta) return { entries: [], nextCursor: null, offset: 0 };
    if (typeof meta.root !== 'string') throw new Error('Missing Cursor session root');
    const lookup = db.prepare('SELECT data FROM blobs WHERE id = ?');
    const root = lookup.get(meta.root)?.data;
    if (!(root instanceof Uint8Array)) throw new Error('Missing Cursor session root blob');
    const refs = cursorMessageRefs(Buffer.from(root));
    if (before !== undefined && before > refs.length)
      throw new RangeError('Stale WF pointer page cursor');

    function* rows() {
      for (let position = (before ?? refs.length) - 1; position >= 0; position--) {
        const id = refs[position];
        if (!id) continue;
        const data = lookup.get(id)?.data;
        if (!(data instanceof Uint8Array)) continue;
        const entries = parseEntries(
          parseRecord(Buffer.from(data).toString('utf8')),
          'cursor',
          position
        );
        if (entries.length) yield { position, entries };
      }
    }
    return { ...paginate(rows(), limit, 'cursor'), offset: 0 };
  } finally {
    db.close();
  }
}

function cursorMessageRefs(root: Buffer): string[] {
  const refs: string[] = [];
  let offset = 0;
  function varint(): number {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const byte = root[offset++];
      if (byte === undefined) break;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Invalid Cursor session root varint');
  }
  while (offset < root.length) {
    const tag = varint();
    const wireType = tag % 8;
    if (wireType === 0) {
      varint();
    } else if (wireType === 2) {
      const length = varint();
      const end = offset + length;
      if (end > root.length) throw new Error('Truncated Cursor session root field');
      // Cursor's root protobuf uses repeated field 1 for the ordered message blob IDs.
      if (tag === 10 && length === 32) refs.push(root.toString('hex', offset, end));
      offset = end;
    } else if (wireType === 1 || wireType === 5) {
      offset += wireType === 1 ? 8 : 4;
      if (offset > root.length) throw new Error('Truncated Cursor session root field');
    } else {
      throw new Error('Invalid Cursor session root wire type');
    }
  }
  return refs;
}

function parseRecord(text: string): NativeRow | undefined {
  return asRecord(parseJson(text));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): NativeRow | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as NativeRow)
    : undefined;
}

function parseEntries(
  native: NativeRow | undefined,
  provider: WfSessionPointer['provider'],
  position: number
): WfPointerEntry[] {
  if (!native) return [];
  if (provider === 'codex') {
    return parseCodexRow(native).map((entry, index) => ({
      ...entry,
      id: `codex:${position}:${index}`,
    }));
  }
  const row = native;
  if (row.type === 'system' || row.type === 'reasoning') return [];
  const entries: WfPointerEntry[] = [];
  const add = (role: WfPointerEntry['role'], text: string, toolName: string | null = null) => {
    if (text)
      entries.push({ id: `${provider}:${position}:${entries.length}`, role, text, toolName });
  };

  if (provider === 'cursor' && Array.isArray(row.content)) {
    for (const part of row.content) {
      const block = asRecord(part);
      const name = typeof block?.toolName === 'string' ? block.toolName : null;
      if (block?.type === 'tool-call') {
        add('tool', toolText(block.input ?? block.args) || name || 'tool', name);
      } else if (block?.type === 'tool-result') {
        const output = block.output ?? block.result;
        add('tool', toolText(asRecord(output)?.value ?? output), name);
      } else if (row.role === 'assistant' || row.role === 'user') {
        add(row.role, contentText([part]));
      }
    }
  } else if (row.type === 'function_call' || row.type === 'custom_tool_call') {
    const toolName = typeof row.name === 'string' && row.name ? row.name : 'tool';
    add('tool', toolText(row.input ?? row.arguments) || toolName, toolName);
  } else if (row.type === 'function_call_output' || row.type === 'custom_tool_call_output') {
    add('tool', contentText(row.output));
  } else if (row.type === 'tool_result' || row.role === 'tool') {
    add('tool', contentText(row.content));
  } else {
    const role = row.type === 'user' || row.type === 'assistant' ? row.type : row.role;
    if (role !== 'user' && role !== 'assistant') return [];
    if (role === 'user' && row.synthetic_reason) return [];
    add(role, contentText(row.content));
    const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
    for (const value of calls) {
      const call = asRecord(value);
      if (!call) continue;
      const name = typeof call.name === 'string' && call.name ? call.name : 'tool';
      add('tool', toolText(call.arguments) || name, name);
    }
  }
  return entries;
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value
    .flatMap((part: unknown) => {
      if (typeof part === 'string') return [part];
      const record = asRecord(part);
      if (typeof record?.text === 'string') return [record.text];
      if (typeof record?.content === 'string') return [record.content];
      return [];
    })
    .filter((part) => part.trim())
    .join('\n')
    .trim();
}

function toolText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return value && typeof value === 'object' ? JSON.stringify(value) : '';
}
