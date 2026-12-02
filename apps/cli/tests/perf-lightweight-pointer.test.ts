import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createWfSessionPointer,
  materializePointerToSession,
  readWfPointerPage,
  type WfSessionPointer,
} from '../src/lib/wf-pointer-reader';
import {
  findNativeSessionFile,
  readNativeSessionLive,
} from '../../../packages/components/src/components/sessions/wf-native-session-live-file';

const sessionId = 'fixture-12345678';
const turnCount = 500;
const largeText = '文'.repeat(8192);
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wf-pointer-')));
  tempDirs.push(dir);
  return dir;
}

function message(turn: number, role: 'user' | 'assistant') {
  return { role, content: [{ type: 'text', text: `${role}-${turn} ${largeText}` }] };
}

function codexRow(turn: number, role: 'user' | 'assistant') {
  return JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', ...message(turn, role) },
  });
}

function cursorFixture(nativePath: string, rows: unknown[]) {
  const db = new DatabaseSync(nativePath);
  try {
    db.exec(
      'PRAGMA journal_mode = WAL; CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); BEGIN'
    );
    const insert = db.prepare('INSERT INTO blobs VALUES (?, ?)');
    const refs = rows.map((row) => {
      const data = Buffer.from(JSON.stringify(row));
      const hash = createHash('sha256').update(data).digest();
      insert.run(hash.toString('hex'), data);
      return Buffer.concat([Buffer.from([0x0a, 0x20]), hash]);
    });
    const orphan = Buffer.from(JSON.stringify(message(999, 'user')));
    insert.run(createHash('sha256').update(orphan).digest('hex'), orphan);
    const root = Buffer.concat([Buffer.from([0x28, 0x05]), ...refs]);
    const latestRootBlobId = createHash('sha256').update(root).digest('hex');
    insert.run(latestRootBlobId, root);
    db.prepare("INSERT INTO meta VALUES ('0', ?)").run(
      Buffer.from(JSON.stringify({ latestRootBlobId })).toString('hex')
    );
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function fixture(
  provider: WfSessionPointer['provider'],
  layout: string,
  status: WfSessionPointer['status']
) {
  const dir = fixtureDir();
  const nativePath = join(dir, layout.replace('SID', sessionId));
  mkdirSync(dirname(nativePath), { recursive: true });
  const rows = Array.from({ length: turnCount }, (_, i) => [
    message(i, 'user'),
    message(i, 'assistant'),
  ]).flat();
  const writer = provider === 'cursor' ? cursorFixture(nativePath, rows) : undefined;
  if (provider === 'codex') {
    writeFileSync(
      nativePath,
      rows
        .map((row) =>
          JSON.stringify({
            type: 'response_item',
            payload: { type: 'message', ...row },
          })
        )
        .join('\n') + '\n'
    );
  } else if (nativePath.endsWith('.jsonl')) {
    writeFileSync(nativePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  } else if (provider === 'grok') {
    writeFileSync(
      nativePath,
      JSON.stringify({
        info: { name: 'synthetic' },
        messages: rows,
        updatedAt: 'synthetic',
        tags: ['synthetic'],
      })
    );
  }
  const pointer = createWfSessionPointer({
    provider,
    nativePath,
    sessionId,
    cwd: dir,
    cardId: 'fixture-card',
    status,
  });
  return { pointer, writer };
}

describe('wf lightweight native pointer', () => {
  const layouts = [
    ['codex', 'rollout-SID.jsonl'],
    ['grok', 'project/SID/chat_history.jsonl'],
    ['grok', 'project/SID/chat_history.json'],
    ['cursor', 'chats/hash/SID/store.db'],
    ['cursor', 'acp-sessions/SID/store.db'],
  ] as const;

  it.each(layouts)('reads and pages %s %s in both card states', async (provider, layout) => {
    const { pointer, writer } = fixture(provider, layout, 'running');
    try {
      expect(Buffer.byteLength(JSON.stringify(pointer))).toBeLessThan(1024);
      expect(pointer.materialized).toBe(false);
      expect(findNativeSessionFile({ kind: provider, sessionId, roots: [pointer.cwd] })).toBe(
        pointer.nativePath
      );
      for (const status of ['running', 'finished'] as const) {
        const current = { ...pointer, status };
        const start = performance.now();
        const first = readWfPointerPage(current);
        const elapsed = performance.now() - start;
        expect(elapsed, `${provider} ${layout} (${status}) tail read in ms`).toBeLessThan(50);
        expect(first.entries).toHaveLength(80);
        expect(first.entries.at(0)?.text.startsWith('user-460 ')).toBe(true);
        expect(first.entries.at(-1)?.text.startsWith('assistant-499 ')).toBe(true);
        expect(first.nextCursor).not.toBeNull();
        const earlier = readWfPointerPage(current, { limit: 37, cursor: first.nextCursor });
        expect(earlier.entries).toHaveLength(74);
        expect(earlier.entries.at(0)?.text.startsWith('user-423 ')).toBe(true);
        expect(earlier.entries.at(-1)?.text.startsWith('assistant-459 ')).toBe(true);
        expect(new Set([...first.entries, ...earlier.entries].map(({ id }) => id)).size).toBe(154);
        const allEarlier = readWfPointerPage(current, {
          limit: turnCount,
          cursor: earlier.nextCursor,
        });
        expect(allEarlier.entries).toHaveLength(846);
        expect(allEarlier.entries.at(0)?.text.startsWith('user-0 ')).toBe(true);
        expect(allEarlier.nextCursor).toBeNull();
      }
      const live = await readNativeSessionLive({
        kind: provider,
        sessionId,
        roots: [pointer.cwd],
        cursor: { offset: 0, entries: [] },
        cardStatus: 'pass',
        page: { limit: 1 },
      });
      expect(live.added.map((entry) => entry.role)).toEqual(['user', 'assistant']);
      expect(live.nextCursor).not.toBeNull();
    } finally {
      writer?.close();
    }
  });

  it('keeps older JSONL cursors stable after append and respects a partial last line', () => {
    const dir = fixtureDir();
    const nativePath = join(dir, `rollout-${sessionId}.jsonl`);
    const pointer = createWfSessionPointer({
      provider: 'codex',
      nativePath,
      sessionId,
      cwd: dir,
      cardId: 'fixture-card',
      status: 'running',
    });
    writeFileSync(nativePath, codexRow(1, 'user') + '\n' + codexRow(2, 'user') + '\n');
    appendFileSync(nativePath, codexRow(2, 'assistant'));
    const running = readWfPointerPage(pointer, { limit: 1 });
    expect(running.entries.map((entry) => entry.role)).toEqual(['user']);
    expect(
      readWfPointerPage({ ...pointer, status: 'finished' }, { limit: 1 }).entries.map(
        (entry) => entry.role
      )
    ).toEqual(['user', 'assistant']);
    appendFileSync(nativePath, '\n' + codexRow(3, 'user') + '\n');
    const earlier = readWfPointerPage(pointer, { limit: 1, cursor: running.nextCursor });
    expect(earlier.entries.at(0)?.text.startsWith('user-1 ')).toBe(true);
    expect(earlier.nextCursor).toBeNull();
  });

  it('preserves JSONL record identity across polling and pages for records larger than a read block', async () => {
    const dir = fixtureDir();
    const nativePath = join(dir, `rollout-${sessionId}.jsonl`);
    const row = JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: largeText.repeat(4) },
    });
    writeFileSync(nativePath, codexRow(0, 'user') + '\n');
    const input = { kind: 'codex', sessionId, roots: [dir], cardStatus: 'running' } as const;
    const initial = await readNativeSessionLive({ ...input, cursor: { offset: 0, entries: [] } });
    appendFileSync(nativePath, row + '\n' + codexRow(1, 'assistant') + '\n');
    const grown = await readNativeSessionLive({ ...input, cursor: initial.cursor });
    const paged = await readNativeSessionLive({
      ...input,
      cursor: initial.cursor,
      page: { limit: 1 },
    });
    expect(grown.added.map((entry) => entry.id)).toEqual(paged.added.map((entry) => entry.id));
    expect(grown.added[0]?.text).toBe(largeText.slice(0, 4000));
    expect(paged.added[0]?.text).toBe(largeText.repeat(4));
    expect(paged.added[1]?.text.startsWith('assistant-1 ')).toBe(true);
  });

  it.each(['bare', 'wrapped'])('parses %s Grok JSON with escaped delimiters', (layout) => {
    const dir = fixtureDir();
    const nativePath = join(dir, `${sessionId}.json`);
    const text = 'text [ ] { } " \\ \\" 结束';
    const rows = JSON.stringify([
      { type: 'user', content: text },
      { type: 'assistant', content: [{ text }] },
      { type: 'user', content: 'next turn' },
    ]);
    const content = layout === 'bare' ? rows : `{"messa\\u0067es":${rows},"tags":["end"]}`;
    writeFileSync(nativePath, content);
    const pointer = createWfSessionPointer({
      provider: 'grok',
      nativePath,
      sessionId,
      cwd: dir,
      cardId: 'fixture-card',
      status: 'finished',
    });
    const tail = readWfPointerPage(pointer, { limit: 1 });
    const earlier = readWfPointerPage(pointer, { limit: 1, cursor: tail.nextCursor });
    expect(tail.entries.map((entry) => entry.text)).toEqual(['next turn']);
    expect(earlier.entries.map((entry) => entry.text)).toEqual([text, text]);
    expect(earlier.nextCursor).toBeNull();
    expect(() => createWfSessionPointer({ ...pointer, cwd: '文'.repeat(400) })).toThrow(RangeError);
  });

  it('retains legacy transcript access and restarts when Grok switches to JSONL', async () => {
    const dir = fixtureDir();
    const messages = Array.from({ length: 41 }, (_, i) => ({ type: 'user', content: `turn-${i}` }));
    const jsonPath = join(dir, `${sessionId}.json`);
    const jsonlPath = join(dir, `${sessionId}.jsonl`);
    writeFileSync(jsonPath, JSON.stringify(messages.slice(0, 1)));
    const input = { kind: 'grok', sessionId, roots: [dir], cardStatus: 'running' } as const;
    const previous = await readNativeSessionLive({ ...input, cursor: { offset: 0, entries: [] } });
    expect(previous.added.map(({ text }) => text)).toEqual(['turn-0']);
    writeFileSync(jsonlPath, messages.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const switched = await readNativeSessionLive({ ...input, cursor: previous.cursor });
    expect(switched.reset).toBe(true);
    expect(switched.added.map(({ text }) => text)).toEqual(messages.map((row) => row.content));
    const paged = await readNativeSessionLive({ ...input, cursor: switched.cursor, page: {} });
    expect(paged.added.map(({ text }) => text)).toEqual(
      messages.slice(1).map((row) => row.content)
    );
    expect(paged.nextCursor).not.toBeNull();
  });

  it('reads ordered Cursor tool calls and results from the current message root', () => {
    const nativePath = join(fixtureDir(), 'store.db');
    const writer = cursorFixture(nativePath, [
      { role: 'user', content: 'show status' },
      { role: 'assistant', content: [{ type: 'tool-call', toolName: 'status', input: {} }] },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolName: 'status', output: { type: 'text', value: 'done' } },
        ],
      },
    ]);
    try {
      const page = readWfPointerPage({ provider: 'cursor', nativePath, status: 'running' });
      expect(page.entries.map(({ role, text, toolName }) => [role, text, toolName])).toEqual([
        ['user', 'show status', null],
        ['tool', '{}', 'status'],
        ['tool', 'done', 'status'],
      ]);
    } finally {
      writer.close();
    }
  });

  it('writes only pointer metadata on explicit takeover and publishes the flag after persistence', async () => {
    const dir = fixtureDir();
    const nativePath = join(dir, `rollout-${sessionId}.jsonl`);
    writeFileSync(nativePath, codexRow(1, 'user') + '\n');
    const pointer = createWfSessionPointer({
      provider: 'codex',
      nativePath,
      sessionId,
      cwd: dir,
      cardId: 'fixture-card',
      status: 'finished',
    });
    const statePath = join(dir, 'sessions.sqlite3');
    const store = new DatabaseSync(statePath);
    try {
      store.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT NOT NULL)');
      const before = readFileSync(statePath);
      expect(readWfPointerPage(pointer).entries).toHaveLength(1);
      expect(readFileSync(statePath).equals(before)).toBe(true);
      const write = store.prepare('INSERT INTO sessions VALUES (?, ?) ON CONFLICT(id) DO NOTHING');
      const persist = (next: WfSessionPointer) => {
        write.run(next.sessionId, JSON.stringify(next));
      };
      const complete = await materializePointerToSession(pointer, persist);
      expect(complete.materialized).toBe(true);
      await materializePointerToSession(complete, persist);
      const row = store.prepare('SELECT metadata FROM sessions').all();
      expect(row).toHaveLength(1);
      expect(JSON.parse(String(row[0]?.metadata))).toEqual(complete);
      expect(Buffer.byteLength(String(row[0]?.metadata))).toBeLessThan(1024);
      store.exec('DROP TABLE sessions');
      await expect(materializePointerToSession(pointer, persist)).rejects.toThrow('no such table');
      expect(pointer.materialized).toBe(false);
    } finally {
      store.close();
    }
  });
});
