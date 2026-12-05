// @vitest-environment jsdom
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { getSessionRoomId, sessionDocSchema, type SessionId } from '@lody/shared';
import { Mirror } from 'loro-mirror';
import { LoroRepo } from 'loro-repo';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { expect, it } from 'vitest';
import { startStateReconciliation } from '../src/providers/state-reconciliation';

it('replays two offline messages in order and once across three reconnects', async () => {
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
      process.env.WF_PORT_BASE ? String(Number(process.env.WF_PORT_BASE) + 15) : '0',
      '--db-path',
      join(dir, 'streams.sqlite'),
      '--protocol',
      'http1',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const sessionId = 'reconnect-fixture' as SessionId;
  const roomId = getSessionRoomId(sessionId);
  const server = await LoroRepo.create({});
  const page = await LoroRepo.create({});
  let reconciler: ReturnType<typeof startStateReconciliation> | undefined;

  const originalDispatcher = getGlobalDispatcher();
  const pageConnections = new Agent({ connections: 1 });
  let activeRead: AbortController | undefined;
  const disposeMirrors: (() => void)[] = [];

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
    const serverDoc = await server.openPersistedDoc(roomId);
    const openMirror = (doc: typeof serverDoc.doc) => {
      const mirror = new Mirror({
        doc,
        schema: sessionDocSchema,
        ignoreUnknownProperties: true,
        initialState: { session: { id: sessionId }, history: [] },
      });
      disposeMirrors.push(() => mirror.dispose());
      return mirror;
    };
    const writer = openMirror(serverDoc.doc);
    const append = (...ids: string[]) =>
      writer.setState((state) => {
        for (const id of ids) {
          state.history.push({
            id,
            role: 'assistant',
            timestamp: '2026-12-06T00:00:00Z',
            finished: true,
            fileDiff: [],
            items: [{ type: 'text', text: id }],
          });
        }
        return state;
      });
    const syncOptions = { scope: 'doc', docIds: [roomId], flockDocIds: [] } as const;
    append('first');
    await server.sync(syncOptions);
    await page.sync(syncOptions);
    const reader = openMirror((await page.openPersistedDoc(roomId)).doc);
    const readHistory = () => reader.getState().history.map(({ id }) => id);
    expect(readHistory()).toEqual(['first']);

    let online = false;
    append('offline-a', 'offline-b');
    await server.sync(syncOptions);
    expect(readHistory()).toEqual(['first']);

    expect((await fetch(baseUrl + '/ds/lody/reconcile-meta', { method: 'PUT' })).ok).toBe(true);
    setGlobalDispatcher(pageConnections);
    const expected = ['first', 'offline-a', 'offline-b'];
    const resume = async () => {
      activeRead = new AbortController();
      const response = await fetch(
        baseUrl + '/ds/lody/reconcile-meta?ephemeral=presence&live=sse',
        {
          signal: activeRead.signal,
        }
      );
      expect(response.ok).toBe(true);
    };
    await resume();
    const options = {
      repo: page,
      canReconcile: () => online,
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
      withReconnectConnection: async (sync: () => Promise<void>) => {
        activeRead?.abort();
        await sync();
      },
    };
    reconciler = startStateReconciliation(options);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      online = true;
      await Promise.all([
        reconciler.afterReconnect(),
        expect.poll(readHistory, { timeout: 2_000 }).toEqual(expected),
      ]);
      expect(readHistory()).toEqual(expected);
      online = false;
      if (attempt < 2) await resume();
    }
  } finally {
    activeRead?.abort();
    reconciler?.dispose();
    setGlobalDispatcher(originalDispatcher);
    await pageConnections.destroy();
    for (const dispose of disposeMirrors) dispose();
    await Promise.all([page.destroy(), server.destroy()]);
    lines.close();
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 12_000);
