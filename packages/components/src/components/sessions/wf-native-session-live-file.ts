import fs from 'node:fs';
import path from 'node:path';

import {
  applyNativeSessionText,
  emptyNativeLiveCursor,
  type NativeLiveCursor,
  type NativeLiveEntry,
  type NativeSessionKind,
} from './wf-native-session-live';

export type { NativeSessionKind };

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_WALK_DEPTH = 8;

export type NativeSessionFileRead = {
  cursor: NativeLiveCursor;
  added: NativeLiveEntry[];
  reset: boolean;
  missing: boolean;
};

export type NativeSessionLiveRead = NativeSessionFileRead & {
  ok: true;
  cardStatus: string | null;
  filePath: string | null;
};

export function defaultNativeSessionRoots(home: string): { codex: string; grok: string } {
  return {
    codex: path.join(home, '.codex', 'sessions'),
    grok: path.join(home, '.grok', 'sessions'),
  };
}

export function readNativeSessionFile(
  filePath: string,
  kind: NativeSessionKind,
  cursor: NativeLiveCursor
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
  if (stat.size < cursor.offset) {
    const text = fs.readFileSync(filePath, 'utf8');
    const fresh = emptyNativeLiveCursor();
    const applied = applyNativeSessionText(fresh, text.endsWith('\n') ? text : `${text}\n`, kind);
    return {
      cursor: { offset: applied.consumedBytes, entries: applied.cursor.entries },
      added: applied.added,
      reset: true,
      missing: false,
    };
  }
  if (stat.size === cursor.offset) {
    return { cursor, added: [], reset: false, missing: false };
  }
  const length = stat.size - cursor.offset;
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, length, cursor.offset);
  } finally {
    fs.closeSync(fd);
  }
  const applied = applyNativeSessionText(cursor, buf.toString('utf8'), kind);
  return {
    cursor: {
      offset: cursor.offset + applied.consumedBytes,
      entries: applied.cursor.entries,
    },
    added: applied.added,
    reset: false,
    missing: false,
  };
}

export function findNativeSessionFile(input: {
  kind: NativeSessionKind;
  sessionId: string;
  roots: readonly string[];
}): string | null {
  if (!SESSION_ID_RE.test(input.sessionId)) return null;
  let best: { filePath: string; mtimeMs: number } | null = null;
  for (const root of input.roots) {
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(root);
    } catch {
      continue;
    }
    const found = walkForSession(rootReal, rootReal, input.kind, input.sessionId, 0);
    if (found && (!best || found.mtimeMs > best.mtimeMs)) best = found;
  }
  return best?.filePath ?? null;
}

export async function readNativeSessionLive(input: {
  kind: NativeSessionKind;
  sessionId: string;
  roots: readonly string[];
  cursor: NativeLiveCursor;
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
  let read = readNativeSessionFile(filePath, input.kind, input.cursor);
  if (read.added.length === 0 && !read.reset && !read.missing && input.waitForGrowth) {
    const grew = await input.waitForGrowth(filePath, input.waitMs ?? 8000);
    if (grew) read = readNativeSessionFile(filePath, input.kind, input.cursor);
  }
  return { ok: true, ...read, cardStatus: input.cardStatus, filePath };
}

function walkForSession(
  rootReal: string,
  dir: string,
  kind: NativeSessionKind,
  sessionId: string,
  depth: number
): { filePath: string; mtimeMs: number } | null {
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
  let best: { filePath: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = walkForSession(rootReal, full, kind, sessionId, depth + 1);
      if (nested && (!best || nested.mtimeMs > best.mtimeMs)) best = nested;
      continue;
    }
    if (!entry.isFile() || !matchesSessionFile(kind, sessionId, full)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!best || stat.mtimeMs > best.mtimeMs) best = { filePath: full, mtimeMs: stat.mtimeMs };
  }
  return best;
}

function matchesSessionFile(kind: NativeSessionKind, sessionId: string, filePath: string): boolean {
  if (kind === 'grok') {
    return path.basename(filePath) === 'chat_history.jsonl' && path.basename(path.dirname(filePath)) === sessionId;
  }
  return path.basename(filePath).endsWith(`${sessionId}.jsonl`);
}
