import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { LoroRepo } from 'loro-repo';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import {
  createLoroStreamUrl,
  getLoroMetaStreamId,
  getLoroStreamIdForDocId,
  getSessionRoomId,
  LORO_STREAMS_BUCKET_ID,
  streamsSnapshotCodec,
  type ACPSessionId,
  type LocalProjectId,
  type MachineId,
  type SessionHistoryInput,
  type WorkspaceId,
} from '@lody/shared';
import { expect, it, vi } from 'vitest';

import { LocalProjectHistorySyncService } from '../src/lib/local-project-history-sync-service';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import { withTimeout } from '../src/lib/loro/timeout-utils';
import type { Logger } from '../src/utils/logger';

function testLogger(onDebug: (message: string) => void): Logger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
    debug: onDebug,
    setLevel: () => {},
    child: () => testLogger(onDebug),
    close: async () => {},
  };
}

it('replays an unloaded offline import after restart and clears it only after remote sync', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'lody-sync-durability-'));
  const workspaceId = 'outbox-test' as WorkspaceId;
  const userId = 'test-user';
  let author: LoroDocumentManager | undefined;
  let reader: LoroRepo | undefined;
  let server: ReturnType<typeof spawn> | undefined;
  let gateway: Server | undefined;
  let gatewayBaseUrl = '';
  // The loopback dev server requires no credentials.
  const streamsTokens = {
    createTokenProvider: () => ({
      getToken: async () => '',
      invalidate: () => {},
      getGatewayBaseUrl: () => gatewayBaseUrl,
      getShardHostSuffix: () => undefined,
      createAuthCallback: () => async () => undefined,
    }),
  };
  const drained = Promise.withResolvers<void>();
  const rejected = Promise.withResolvers<void>();
  const logger = testLogger((message) => {
    if (message.includes('Confirmed pending remote sync for ')) drained.resolve();
    if (/^Pending remote sync for .* will retry:/.test(message)) rejected.resolve();
  });

  vi.stubEnv('LODY_DATA_DIR', tempDir);
  vi.stubEnv('LODY_PLATFORM', 'self-hosted');
  try {
    author = await LoroDocumentManager.create(workspaceId, userId, logger, { streamsTokens });
    const service = new LocalProjectHistorySyncService(
      author,
      logger,
      { workspaceId, userId, machineId: 'test-machine' as MachineId },
      { cliType: 'builtin', agentType: 'codex' }
    );
    const acpSessionId = 'synthetic-codex-session' as ACPSessionId;
    const turn: SessionHistoryInput = {
      id: 'synthetic-turn',
      role: 'user',
      timestamp: new Date(0).toISOString(),
      items: [{ type: 'text', text: 'synthetic offline conversation' }],
      fileDiff: [],
    };
    const { sessionId } = await service['importNewSession']({
      info: { sessionId: acpSessionId, title: 'Offline import' },
      acpSessionId,
      project: { kind: 'local', localProjectId: 'test-project' as LocalProjectId },
      materialized: {
        history: [turn],
        turnHashes: ['synthetic-hash'],
        replayDigest: 'synthetic-digest',
        droppedNotifications: 0,
      },
    });
    const docId = getSessionRoomId(sessionId);
    expect(author.sessions.has(sessionId)).toBe(false);
    await author.cleanUp({ preserveSessionStatus: true });
    author = undefined;

    const outboxPath = path.join(tempDir, 'loro-repo', workspaceId, 'remote-sync-outbox.sqlite3');
    await expect(stat(outboxPath)).resolves.toBeDefined();
    const pendingDocs = () => {
      const db = new Database(outboxPath, { readonly: true, fileMustExist: true });
      try {
        return db.prepare('SELECT doc_id FROM pending_remote_sync').all();
      } finally {
        db.close();
      }
    };
    expect(pendingDocs()).toEqual([{ doc_id: docId }]);

    // The same real dev server used by the Streams RPC integration tests.
    const rpcDir = fileURLToPath(new URL('../../../packages/loro-streams-rpc/', import.meta.url));
    server = spawn(
      path.join(rpcDir, 'node_modules', '.bin', 'loro'),
      [
        'dev',
        '--host',
        '127.0.0.1',
        '--port',
        process.env.WF_PORT_BASE ?? '0',
        '--db-path',
        path.join(tempDir, 'streams.sqlite3'),
        '--protocol',
        'http1',
        '--json',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const startup = new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      server?.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      server?.once('error', reject);
      server?.once('exit', (code) =>
        reject(new Error(`Streams server exited with ${code}: ${stderr}`))
      );
      server?.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        try {
          const baseUrl: unknown = JSON.parse(stdout).data?.baseUrl;
          if (typeof baseUrl === 'string') resolve(baseUrl);
        } catch {
          // Wait for the complete JSON envelope.
        }
      });
    });
    const streamsBaseUrl = await withTimeout(startup, 10_000, 'Loopback Streams did not start');
    expect(
      (await fetch(`${streamsBaseUrl}/ds/${LORO_STREAMS_BUCKET_ID}`, { method: 'PUT' })).ok
    ).toBe(true);

    // Keep meta reachable while rejecting one document's requests until the first replay fails.
    const blockedPath = new URL(
      createLoroStreamUrl({
        baseUrl: streamsBaseUrl,
        bucketId: LORO_STREAMS_BUCKET_ID,
        streamId: getLoroStreamIdForDocId(workspaceId, docId),
      })
    ).pathname;
    let allowDocument = false;
    gateway = createServer((incoming, outgoing) => {
      const url = new URL(incoming.url ?? '/', streamsBaseUrl);
      if (!allowDocument && url.pathname.startsWith(blockedPath)) {
        incoming.resume();
        outgoing.writeHead(403).end();
        return;
      }
      const upstream = request(
        url,
        { method: incoming.method, headers: incoming.headers },
        (res) => {
          outgoing.writeHead(res.statusCode ?? 502, res.headers);
          res.pipe(outgoing);
        }
      );
      upstream.on('error', () => outgoing.destroy());
      outgoing.on('close', () => upstream.destroy());
      incoming.pipe(upstream);
    });
    const listening = once(gateway, 'listening');
    gateway.listen(
      process.env.WF_PORT_BASE ? Number(process.env.WF_PORT_BASE) + 1 : 0,
      '127.0.0.1'
    );
    await listening;
    const address = gateway.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing loopback gateway address');
    gatewayBaseUrl = `http://127.0.0.1:${address.port}`;

    author = await LoroDocumentManager.create(workspaceId, userId, logger, { streamsTokens });
    expect(pendingDocs()).toEqual([{ doc_id: docId }]);
    expect(author.sessions.size).toBe(0);

    await author.attachRemoteStreamsTransport();
    await withTimeout(rejected.promise, 10_000, 'Streams did not reject the first replay');
    expect(pendingDocs()).toEqual([{ doc_id: docId }]);
    allowDocument = true;
    await withTimeout(drained.promise, 10_000, 'Pending remote sync did not complete');
    expect(pendingDocs()).toEqual([]);
    expect(author.sessions.size).toBe(0);

    // Pull from a separate repository with no local author state.
    reader = await LoroRepo.create({});
    await reader.addTransport(
      'streams',
      new StreamsTransportAdapter({
        baseUrl: streamsBaseUrl,
        bucketId: LORO_STREAMS_BUCKET_ID,
        metaStreamId: getLoroMetaStreamId(workspaceId),
        docStreamId: (id) => getLoroStreamIdForDocId(workspaceId, id),
        flockDocStreamId: (id) => id,
        snapshotCodec: streamsSnapshotCodec,
      })
    );
    await reader.sync({ scope: 'full', docIds: [docId], flockDocIds: [] });
    expect((await reader.getDocMeta(docId))?.meta).toMatchObject({
      title: 'Offline import',
      externalHistory: { importedTurnCount: 1, sourceAcpSessionId: acpSessionId },
    });
    const { doc } = await reader.openPersistedDoc(docId);
    expect(doc.toJSON()).toMatchObject({
      history: [expect.objectContaining({ id: turn.id, items: turn.items })],
      externalHistoryCursor: { importedTurnHashes: ['synthetic-hash'] },
    });
  } finally {
    try {
      await reader?.destroy();
      await author?.cleanUp({ preserveSessionStatus: true });
    } finally {
      if (gateway?.listening) {
        gateway.closeAllConnections();
        await new Promise<void>((resolve) => gateway?.close(() => resolve()));
      }
      if (server?.pid && server.exitCode === null && server.signalCode === null) {
        const exited = once(server, 'exit');
        server.kill('SIGTERM');
        await exited;
      }
      vi.unstubAllEnvs();
      await rm(tempDir, { recursive: true, force: true });
    }
  }
});
