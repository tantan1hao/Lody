/**
 * Runtime helpers for scripts/bg-tasks-check.mjs.
 *
 * Everything here runs from source (esbuild-bundled by the check script) so the
 * browser check exercises the same conversion the machine runs on history
 * sync: the ACP extension's replay notification conversion, then
 * buildHistoryReplayImport. The machine responder is the real
 * LoroStreamsMachineRpcServer with only the filesystem access stubbed to the
 * sample's tasks/ directory — the web reaches it through the same Streams RPC
 * path production uses.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { toAcpNotifications } from '../../../packages/acp-extension-claude/src/acp-agent.js';
import { buildHistoryReplayImport } from '../../../packages/shared/src/acp/history-replay-import.js';
import type { SessionHistoryInput } from '../../../packages/shared/src/schema.js';
import { filePreviewV3Error } from '../../../packages/shared/src/file-preview.js';
import { LoroStreamsMachineRpcServer } from '../../../packages/loro-streams-rpc/src/machine-rpc-server.js';
import { createLoroStreamsJsonStreamClient } from '../../../packages/loro-streams-rpc/src/rpc.js';

export type ConvertedSampleSession = {
  sessionId: string;
  history: SessionHistoryInput[];
};

const SAMPLE_SESSION_ID = '11111111-2222-4333-8444-555555555555';

function replayClient() {
  return {
    sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
    readTextFile: async () => ({ content: '' }),
    writeTextFile: async () => ({}),
  };
}

function replayLogger() {
  return {
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
  };
}

/** Convert the sample transcript exactly the way a history sync would persist it. */
export function convertSampleSession(sampleDir: string): ConvertedSampleSession {
  const client = replayClient() as never;
  const logger = replayLogger() as never;
  const toolUseCache: Record<string, unknown> = {};
  const notifications: unknown[] = [];
  for (const line of readFileSync(join(sampleDir, 'session.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)) {
    const record = JSON.parse(line);
    const content = record.message?.content;
    if (content == null) continue;
    // The extension's replay loop stamps each notification with the transcript
    // record's own timestamp (replaySessionHistory in acp-agent.ts).
    const replayTimestamp =
      typeof record.timestamp === 'string' ? record.timestamp : undefined;
    const stamped = (notification: unknown) =>
      replayTimestamp ? { ...notification, timestamp: replayTimestamp } : notification;
    notifications.push(
      ...toAcpNotifications(
        content,
        record.message.role === 'assistant' ? 'assistant' : 'user',
        SAMPLE_SESSION_ID,
        toolUseCache,
        client,
        logger,
        { registerHooks: false, clientCapabilities: {}, cwd: '/Users/sample/project' },
      ).map(stamped),
    );
  }
  const replay = buildHistoryReplayImport(notifications as never, {
    provider: { cliType: 'builtin', agentType: 'claude' },
    acpSessionId: SAMPLE_SESSION_ID,
  });
  return { sessionId: SAMPLE_SESSION_ID, history: replay.history };
}

export type MachineResponder = {
  ready: Promise<void>;
  setMissing: (files: ReadonlySet<string>) => void;
  stop: () => void;
};

/**
 * Serve the sample's task outputs over the real machine RPC path. The sample
 * transcript records /tmp/claude-sample/tasks/<id>.output, which does not exist;
 * requests for those paths read the sample directory instead. Files named in
 * the missing set answer file_not_found, which is what "the output is gone"
 * looks like to the panel.
 */
export function startMachineResponder(args: {
  baseUrl: string;
  workspaceId: string;
  machineId: string;
  tasksDir: string;
}): MachineResponder {
  const missing = new Set<string>();
  const streamClient = createLoroStreamsJsonStreamClient({
    bucketId: 'lody',
    getToken: async () => '',
    baseUrl: args.baseUrl,
    // The production gateway serves SSE; the local loro dev server used by
    // this check only answers long-poll reads.
    liveMode: 'long-poll',
  });
  const server = new LoroStreamsMachineRpcServer({
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    streamClient,
    getMachineStatus: async () => ({ ok: true }) as never,
    previewFile: async (request: { path: string }) => {
      console.log('[bg-check responder] previewFile', request.path);
      const name = basename(request.path);
      if (!/^\w[-\w]*\.output$/.test(name) || missing.has(name)) {
        return filePreviewV3Error('file_not_found', { path: request.path });
      }
      let text: string;
      try {
        text = readFileSync(join(args.tasksDir, name), 'utf8');
      } catch {
        return filePreviewV3Error('file_not_found', { path: request.path });
      }
      const bytes = Buffer.byteLength(text);
      return {
        status: 'ok' as const,
        v: 3 as const,
        path: request.path,
        digest: 'sha256:' + createHash('sha256').update(text).digest('hex'),
        kind: 'text' as const,
        content: { encoding: 'utf8-plain' as const, text, rawBytes: bytes },
        sizeBytes: bytes,
      };
    },
    controlBackgroundTask: async () => ({
      ok: false,
      error: 'This archived session has no live background task registry.',
    }),
  });
  return {
    ready: server.start(),
    setMissing: (files) => {
      missing.clear();
      for (const file of files) missing.add(file);
    },
    stop: () => server.stop(),
  };
}
