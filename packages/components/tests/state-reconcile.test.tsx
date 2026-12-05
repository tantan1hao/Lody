// @vitest-environment jsdom
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { getSessionRoomId, type SessionId } from '@lody/shared';
import { LoroRepo } from 'loro-repo';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import { expect, it } from 'vitest';
import { startStateReconciliation } from '../src/providers/state-reconciliation';

it('catches up dropped session updates when the page becomes visible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lody-reconcile-'));
  const cli = resolve('../loro-streams-rpc/node_modules/@loro-dev/loro-cli/bin/loro.mjs');
  const child = spawn(
    process.execPath,
    [
      cli,
      'dev',
      '--host',
      '127.0.0.1',
      '--port',
      process.env.WF_PORT_BASE ? String(Number(process.env.WF_PORT_BASE) + 5) : '0',
      '--db-path',
      join(dir, 'streams.sqlite'),
      '--protocol',
      'http1',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const roomId = getSessionRoomId('reconcile-fixture' as SessionId);
  const server = await LoroRepo.create({});
  const page = await LoroRepo.create({});
  let reconciler: ReturnType<typeof startStateReconciliation> | undefined;

  try {
    let baseUrl: string | undefined;
    for await (const line of lines) {
      if (line.startsWith('baseUrl: ')) {
        baseUrl = line.slice('baseUrl: '.length);
        break;
      }
    }
    if (!baseUrl) throw new Error('Isolated Streams server did not start');
    expect((await fetch(baseUrl + '/ds/lody', { method: 'PUT' })).ok).toBe(true);
    for (const repo of [server, page]) {
      await repo.addTransport(
        'server',
        new StreamsTransportAdapter({
          baseUrl,
          bucketId: 'lody',
          metaStreamId: 'reconcile-meta',
        })
      );
    }
    await server.upsertDocMeta(roomId, {
      title: 'Before',
      status: { type: 'running' },
      isArchived: false,
    });
    const serverDoc = await server.openPersistedDoc(roomId);
    serverDoc.doc.getList('history').push('first');
    serverDoc.doc.commit();
    const syncOptions = { scope: 'full', docIds: [roomId], flockDocIds: [] } as const;
    await server.sync(syncOptions);
    await page.sync(syncOptions);
    const pageDoc = await page.openPersistedDoc(roomId);
    const readHistory = () => pageDoc.doc.getList('history').toJSON().map(String);
    expect(readHistory()).toEqual(['first']);
    expect((await page.getDocMeta(roomId))?.meta.title).toBe('Before');

    await server.upsertDocMeta(roomId, {
      title: 'After',
      status: { type: 'idle' },
      isArchived: true,
    });
    serverDoc.doc.getList('history').push('second');
    serverDoc.doc.commit();
    await server.sync(syncOptions);

    expect(readHistory()).toEqual(['first']);
    expect((await page.getDocMeta(roomId))?.meta.isArchived).toBe(false);

    reconciler = startStateReconciliation({
      repo: page,
      canReconcile: () => true,
      getSessionHistories: () =>
        new Map([
          [
            roomId,
            () => ({
              count: readHistory().length,
              lastId: readHistory().at(-1),
            }),
          ],
        ]),
    });

    const observed = AbortSignal.timeout(2_000);
    const historyUpdated = new Promise<void>((resolve) => {
      const unsubscribe = pageDoc.doc.subscribe(() => {
        if (readHistory().length > 1) finish();
      });
      const finish = () => {
        unsubscribe();
        observed.removeEventListener('abort', finish);
        resolve();
      };
      observed.addEventListener('abort', finish, { once: true });
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await historyUpdated;
    expect(readHistory()).toEqual(['first', 'second']);
    expect((await page.getDocMeta(roomId))?.meta).toMatchObject({
      title: 'After',
      status: { type: 'idle' },
      isArchived: true,
    });
  } finally {
    reconciler?.dispose();
    await Promise.all([page.destroy(), server.destroy()]);
    lines.close();
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});
