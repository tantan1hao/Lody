import fs from 'node:fs';
import path from 'node:path';

import {
  readWfJsonlGrowth,
  readWfPointerPage,
  type WfPointerPageOptions,
  type WfSessionPointer,
} from '../../../../../apps/cli/src/lib/wf-pointer-reader';
import { clipNativeLiveEntryText, type NativeLiveCursor, type NativeLiveEntry } from './wf-native-session-live';

export type NativeSessionKind = WfSessionPointer['provider'];

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_WALK_DEPTH = 8;
// Legacy IPC conveys versions and JSONL byte offsets in the same integer slot.
const DOCUMENT_OFFSET_BASE = 2 ** 52;

export type NativeSessionFileRead = {
  cursor: NativeLiveCursor;
  added: NativeLiveEntry[];
  reset: boolean;
  missing: boolean;
  nextCursor?: string | null;
};

export type NativeSessionLiveRead = NativeSessionFileRead & {
  ok: true;
  cardStatus: string | null;
  filePath: string | null;
};

export function defaultNativeSessionRoots(home: string): Record<NativeSessionKind, string> {
  return {
    codex: path.join(home, '.codex', 'sessions'),
    grok: path.join(home, '.grok', 'sessions'),
    cursor: path.join(home, '.cursor'),
  };
}

export function readNativeSessionFile(
  filePath: string,
  kind: NativeSessionKind,
  cursor: NativeLiveCursor,
  page?: WfPointerPageOptions,
  status: WfSessionPointer['status'] = 'running'
): NativeSessionFileRead {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { cursor, added: [], reset: false, missing: true };
  }
  if (!stat.isFile()) {
    return { cursor, added: [], reset: false, missing: true };
  }
  const document = kind === 'cursor' || path.extname(filePath) === '.json';
  const wal =
    kind === 'cursor' && !page
      ? fs.statSync(`${filePath}-wal`, { throwIfNoEntry: false })
      : undefined;
  const version =
    DOCUMENT_OFFSET_BASE + Math.trunc(Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0) * 1024);
  if (!page && document && cursor.offset === version) {
    return { cursor, added: [], reset: false, missing: false };
  }
  if (page || document) {
    const result = readWfPointerPage({ provider: kind, nativePath: filePath, status }, page);
    const entries = page ? result.entries : clipEntries(result.entries);
    return {
      cursor: { offset: document ? version : result.offset, entries },
      added: entries,
      reset: !page && cursor.offset > 0,
      missing: false,
      nextCursor: result.nextCursor,
    };
  }
  if (stat.size === cursor.offset) {
    return { cursor, added: [], reset: false, missing: false };
  }
  // The legacy IPC only round-trips an offset. It needs the complete initial
  // history until its caller can send an older-page cursor.
  const reset = cursor.offset > stat.size || cursor.offset >= DOCUMENT_OFFSET_BASE;
  const growth = readWfJsonlGrowth(
    { provider: kind, nativePath: filePath, status },
    reset ? 0 : cursor.offset
  );
  const added = clipEntries(growth.entries);
  return {
    cursor: {
      offset: growth.offset,
      entries: reset ? added : cursor.entries.concat(added),
    },
    added,
    reset,
    missing: false,
  };
}

function clipEntries(entries: NativeLiveEntry[]) {
  return entries.map((entry) => ({ ...entry, text: clipNativeLiveEntryText(entry) }));
}

export function findNativeSessionFile(input: {
  kind: NativeSessionKind;
  sessionId: string;
  roots: readonly string[];
}): string | null {
  if (!SESSION_ID_RE.test(input.sessionId)) return null;
  let best: NativeFileMatch | null = null;
  for (const root of input.roots) {
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(root);
    } catch {
      continue;
    }
    const found = walkForSession(rootReal, rootReal, input.kind, input.sessionId, 0);
    best = preferredMatch(best, found);
  }
  return best?.filePath ?? null;
}

export async function readNativeSessionLive(input: {
  kind: NativeSessionKind;
  sessionId: string;
  roots: readonly string[];
  cursor: NativeLiveCursor;
  page?: WfPointerPageOptions;
  cardStatus: string | null;
  waitMs?: number;
  waitForGrowth?: (filePath: string, timeoutMs: number) => Promise<boolean>;
}): Promise<NativeSessionLiveRead> {
  const filePath = findNativeSessionFile(input);
  if (!filePath) {
    return {
      ok: true,
      cursor: input.cursor,
      added: [],
      reset: false,
      missing: true,
      cardStatus: input.cardStatus,
      filePath: null,
    };
  }
  const running = !input.cardStatus || ['running', 'queued', 'waiting'].includes(input.cardStatus);
  const status = running ? 'running' : 'finished';
  let read = readNativeSessionFile(filePath, input.kind, input.cursor, input.page, status);
  if (
    !input.page &&
    read.added.length === 0 &&
    !read.reset &&
    !read.missing &&
    input.waitForGrowth
  ) {
    const grew = await input.waitForGrowth(filePath, input.waitMs ?? 8000);
    if (grew) read = readNativeSessionFile(filePath, input.kind, input.cursor, undefined, status);
  }
  return { ok: true, ...read, cardStatus: input.cardStatus, filePath };
}

function walkForSession(
  rootReal: string,
  dir: string,
  kind: NativeSessionKind,
  sessionId: string,
  depth: number
): NativeFileMatch | null {
  if (depth > MAX_WALK_DEPTH) return null;
  let dirReal: string;
  try {
    dirReal = fs.realpathSync(dir);
  } catch {
    return null;
  }
  if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}${path.sep}`)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best: NativeFileMatch | null = null;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = walkForSession(rootReal, full, kind, sessionId, depth + 1);
      best = preferredMatch(best, nested);
      continue;
    }
    if (!entry.isFile() || !matchesSessionFile(kind, sessionId, full)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    const priority =
      kind === 'grok'
        ? Number(entry.name.endsWith('.jsonl'))
        : kind === 'cursor'
          ? Number(path.basename(path.dirname(path.dirname(dir))) === 'chats')
          : 0;
    best = preferredMatch(best, { filePath: full, mtimeMs: stat.mtimeMs, priority });
  }
  return best;
}

type NativeFileMatch = { filePath: string; mtimeMs: number; priority: number };

function preferredMatch(current: NativeFileMatch | null, candidate: NativeFileMatch | null) {
  if (!candidate) return current;
  if (
    !current ||
    candidate.priority > current.priority ||
    (candidate.priority === current.priority && candidate.mtimeMs > current.mtimeMs)
  )
    return candidate;
  return current;
}

function matchesSessionFile(kind: NativeSessionKind, sessionId: string, filePath: string): boolean {
  const name = path.basename(filePath);
  const parent = path.basename(path.dirname(filePath));
  if (kind === 'cursor') return name === 'store.db' && parent === sessionId;
  if (kind === 'grok') {
    return (
      (parent === sessionId && (name === 'chat_history.jsonl' || name === 'chat_history.json')) ||
      name === `${sessionId}.json` ||
      name === `${sessionId}.jsonl`
    );
  }
  return name === `${sessionId}.jsonl` || name.endsWith(`-${sessionId}.jsonl`);
}
