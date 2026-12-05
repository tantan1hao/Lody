import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineId, WorkspaceId } from '@lody/shared';
import Database from 'better-sqlite3';
import { LoroDoc, LoroList, LoroMap, LoroText } from 'loro-crdt';
import { LoroRepo } from 'loro-repo';
import { SqliteRepoStore } from 'loro-repo/storage/sqlite';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactLoroRepo } from '../src/lib/loro/compact-repo';
import { MachineFlockSyncCoordinator } from '../src/lib/loro/machine-flock-sync-coordinator';
import { RemoteSyncPersister } from '../src/lib/loro/remote-sync-persister';
import { createLogger } from '../src/utils/logger';

it('backs off Machine Flock room errors despite repeated writes and online notices', async ({
  onTestFinished,
}) => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(403, { connection: 'close' }).end('Forbidden');
  });
  onTestFinished(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(process.env.WF_PORT_BASE ?? 0), '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback server has no TCP port');
  const repo = await LoroRepo.create({});
  const notices: string[] = [];
  const logger = createLogger({ level: 'silent' });
  const coordinator = new MachineFlockSyncCoordinator({
    repo,
    workspaceId: 'synthetic-workspace' as WorkspaceId,
    logger: { ...logger, debug: (line) => notices.push(String(line)) },
    retryBaseDelayMs: 5_000,
    retryMaxDelayMs: 20_000,
    random: () => 0.75,
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await repo.addTransport(
      'streams',
      new StreamsTransportAdapter({
        bucketId: 'synthetic',
        metaStreamId: 'meta',
        baseUrl: `http://127.0.0.1:${address.port}`,
        auth: async () => 'synthetic',
        persistence: { mode: 'ephemeral' },
      }),
      { ephemeral: true }
    );
    const machine = 'synthetic-machine' as MachineId;
    coordinator.markDirty(machine);
    expect(await coordinator.syncNow(machine)).toBe(false);
    expect(notices.some((line) => line.includes('Machine Flock room became error'))).toBe(true);
    expect(requests).toBeGreaterThan(0);

    for (const delay of [5_500, 11_000, 20_000, 20_000]) {
      const before = requests;
      for (let i = 0; i < 4; i++) {
        coordinator.markDirty(machine);
        coordinator.retryDirtyNow('streams-online');
        await coordinator.ensureJoined(machine);
        expect(await coordinator.syncNow(machine)).toBe(false);
      }
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(requests).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(await coordinator.syncNow(machine)).toBe(false);
      expect(requests).toBeGreaterThan(before);
    }
  } finally {
    try {
      await coordinator.cleanUp();
    } finally {
      vi.useRealTimers();
      try {
        await repo.destroy();
      } finally {
        await logger.close();
      }
    }
  }
});

it('coalesces duplicate cursor barriers and writes only the requested replicas to SQLite', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lody-perf-sync-'));
  const dbPath = join(directory, 'repo.sqlite3');
  const store = new SqliteRepoStore({ path: dbPath });
  const repo = await LoroRepo.create({
    storageAdapter: store.storage,
    docPersistDebounceMs: 60_000,
    flockDocPersistDebounceMs: 60_000,
  });
  vi.useFakeTimers();
  const errors: unknown[] = [];
  const persister = new RemoteSyncPersister(repo, {
    debounceMs: 250,
    onError: (error) => errors.push(error),
  });
  try {
    const { doc } = await repo.openPersistedDoc('session-target');
    const { doc: unrelated } = await repo.openPersistedDoc('session-unrelated');
    const { flock } = await repo.openFlockDoc('machine-target');
    doc.getMap('session').set('message', 'Durable message');
    doc.commit();
    unrelated.getMap('session').set('message', 'Waiting for its own write');
    unrelated.commit();
    flock.set(['status'], 'ready');
    flock.commit();

    const docBarrier = persister.persistDoc('session-target', doc);
    expect(persister.persistDoc('session-target', doc)).toBe(docBarrier);
    const flockBarrier = persister.persistFlock('machine-target', flock);
    expect(persister.persistFlock('machine-target', flock)).toBe(flockBarrier);
    const stale = expect(persister.persistDoc('session-target', new LoroDoc())).rejects.toThrow();
    const reader = new SqliteRepoStore({ path: dbPath });
    try {
      await vi.advanceTimersByTimeAsync(249);
      expect(await reader.storage.loadDoc('session-target')).toBeUndefined();
      expect(await reader.storage.loadFlockDoc('machine-target')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([docBarrier, flockBarrier, stale]);
      expect((await reader.storage.loadDoc('session-target'))?.toJSON()).toEqual({
        session: { message: 'Durable message' },
      });
      expect((await reader.storage.loadFlockDoc('machine-target'))?.get(['status'])).toBe('ready');
      expect(await reader.storage.loadDoc('session-unrelated')).toBeUndefined();
      expect(errors).toHaveLength(1);
    } finally {
      reader.close();
    }
  } finally {
    await persister.close();
    await repo.destroy();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Loro repo compaction', () => {
  const roomId = 'session-synthetic';
  const options = { thresholdBytes: 10 * 1024 };
  let directory: string;
  let dbPath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'lody-perf-'));
    dbPath = join(directory, 'repo.sqlite3');
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  async function seedRepo(editCount = 400): Promise<LoroDoc> {
    const store = new SqliteRepoStore({ path: dbPath });
    const doc = new LoroDoc();
    const state = doc.getMap('session');
    try {
      for (let i = 0; i < editCount; i++) {
        state.set('draft', createHash('sha256').update(String(i)).digest('hex'));
      }
      state.set('draft', 'Latest draft');
      const history = state.setContainer('history', new LoroList());
      const message = history.pushContainer(new LoroMap());
      doc.configTextStyle({ bold: { expand: 'after' } });
      const text = message.setContainer('text', new LoroText());
      text.insert(0, 'A synthetic message');
      text.mark({ start: 0, end: 1 }, 'bold', true);
      doc.commit();
      await store.storage.save({
        type: 'doc-snapshot',
        docId: roomId,
        snapshot: doc.export({ mode: 'snapshot' }),
      });
      const version = doc.version();
      state.set('latestMessage', 'Retain a message stored only in doc_updates');
      doc.commit();
      await store.storage.save({
        type: 'doc-update',
        docId: roomId,
        update: doc.export({ mode: 'update', from: version }),
      });
      const task = new LoroDoc();
      task.getMap('task').set('title', 'Do not compact non-session documents');
      await store.storage.save({
        type: 'doc-snapshot',
        docId: 'task-unrelated',
        snapshot: task.export({ mode: 'snapshot' }),
      });
      return doc;
    } finally {
      store.close();
    }
  }

  it('previews savings and preserves session state, version and future writes after VACUUM', { timeout: 90_000 }, async () => {
    const original = await seedRepo(20_000);
    const dbBefore = readFileSync(dbPath);
    const filesBefore = readdirSync(directory);
    const preview = compactLoroRepo(dbPath, { ...options, dryRun: true });
    expect(preview.candidates.map((candidate) => candidate.roomId)).toEqual([roomId]);
    expect(preview.candidates[0]?.afterBytes).toBeLessThan(
      (preview.candidates[0]?.beforeBytes ?? 0) / 10
    );
    expect(readFileSync(dbPath)).toEqual(dbBefore);
    expect(readdirSync(directory)).toEqual(filesBefore);

    const result = compactLoroRepo(dbPath, { ...options, dryRun: false });
    expect(result.candidates).toEqual(preview.candidates);
    expect(result.afterBytes).toBe(statSync(dbPath).size);
    expect(result.afterBytes).toBeLessThan(result.beforeBytes / 10);

    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.prepare('SELECT doc_id FROM doc_updates').all()).toEqual([]);
    } finally {
      db.close();
    }

    const store = new SqliteRepoStore({ path: dbPath });
    try {
      const reopened = await store.storage.loadDoc(roomId);
      expect(reopened?.isShallow()).toBe(true);
      expect(reopened?.toJSON()).toEqual(original.toJSON());
      expect(reopened?.version().compare(original.version())).toBe(0);
      expect(reopened?.getByPath('session/history/0/text')).toBeInstanceOf(LoroText);
      const message = reopened?.getByPath('session/history/0/text');
      expect(message instanceof LoroText && message.toDelta()).toEqual([
        { insert: 'A', attributes: { bold: true } },
        { insert: ' synthetic message' },
      ]);
      expect((await store.storage.loadDoc('task-unrelated'))?.isShallow()).toBe(false);

      const version = original.version();
      original.getMap('session').set('afterCompaction', 'A new turn can still be saved');
      original.commit();
      await store.storage.save({
        type: 'doc-update',
        docId: roomId,
        update: original.export({ mode: 'update', from: version }),
      });
      expect((await store.storage.loadDoc(roomId))?.toJSON()).toEqual(original.toJSON());
    } finally {
      store.close();
    }
  });

  it('refuses an open repository and a repository with remote cursors', async () => {
    await seedRepo();
    const db = new Database(dbPath, { timeout: 0 });
    try {
      db.prepare('SELECT doc_id FROM docs').all();
      expect(() => compactLoroRepo(dbPath, { ...options, dryRun: false })).toThrow(/locked|busy/i);
      db.prepare('INSERT INTO remote_cursors VALUES (?, ?, ?, ?)').run(
        'https://example.invalid/session',
        '0',
        '{}',
        1
      );
      const walBefore = readFileSync(`${dbPath}-wal`);
      expect(walBefore.length).toBeGreaterThan(0);
      expect(compactLoroRepo(dbPath, { ...options, dryRun: true }).candidates).toHaveLength(1);
      expect(readFileSync(`${dbPath}-wal`)).toEqual(walBefore);
    } finally {
      db.close();
    }
    const dbBefore = readFileSync(dbPath);
    expect(() => compactLoroRepo(dbPath, { ...options, dryRun: false })).toThrow(/remote cursors/i);
    expect(readFileSync(dbPath)).toEqual(dbBefore);
  });

  it('rolls back the entire database when any candidate has unresolved updates', async () => {
    const original = await seedRepo();
    const previous = original.version();
    original.getMap('session').set('unresolved', true);
    original.commit();
    const store = new SqliteRepoStore({ path: dbPath });
    try {
      await store.storage.save({
        type: 'doc-update',
        docId: 'session-unresolved',
        update: original.export({ mode: 'update', from: previous }),
      });
    } finally {
      store.close();
    }
    const dbBefore = readFileSync(dbPath);
    expect(() => compactLoroRepo(dbPath, { thresholdBytes: 1, dryRun: false })).toThrow(
      /Cannot compact session-unresolved.*Unresolved Loro updates/
    );
    expect(readFileSync(dbPath)).toEqual(dbBefore);
  });
});
