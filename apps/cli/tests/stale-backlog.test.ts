import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../src/utils/logger';
import { SessionDispatchWatcher } from '../src/session/session-dispatch-watcher';
import type { SessionExecutionService } from '../src/session/session-execution-service';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import {
  type MessageContent,
  type SessionHistoryInput,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';

const MINUTE = 60_000;
const MACHINE_ID = 'machine-1';
const USER_ID = 'user-1';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  setLevel: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

type WatcherDeps = ConstructorParameters<typeof SessionDispatchWatcher>[0];

const createTestUserResolver = () => ({
  resolve: vi.fn(async (userId: string) => ({
    id: userId,
    name: `${userId}@lody.test`,
    email: `${userId}@lody.test`,
  })),
  clear: vi.fn(),
});

const addPreparedDispatchShim = (
  executionService: SessionExecutionService
): SessionExecutionService => {
  const service = executionService as SessionExecutionService & {
    dispatchPreparedSessionTurn?: (options: {
      dispatchSource: string;
      accessPromise: Promise<{ outcome: string }>;
      requestPromise: Promise<{ mode: 'create' | 'continue'; request: { userTurnId?: string } }>;
      onAccessAllowed: () => void | Promise<void>;
      onAccessDenied: (access: { outcome: 'denied'; reason: unknown }) => void | Promise<void>;
      onAccessIndeterminate: (access: {
        outcome: 'indeterminate';
        error?: unknown;
      }) => void | Promise<void>;
    }) => Promise<void>;
    startSession?: (request: { userTurnId?: string }, options?: unknown) => Promise<void>;
    continueSession?: (request: { userTurnId?: string }, options?: unknown) => Promise<void>;
    tryAcquireSessionRewriteConflictLease?: () => (() => void) | null;
  };
  service.tryAcquireSessionRewriteConflictLease ??= () => () => {};
  if (service.dispatchPreparedSessionTurn) {
    return executionService;
  }
  service.dispatchPreparedSessionTurn = vi.fn(async (options) => {
    const access = await options.accessPromise;
    if (access.outcome === 'denied') {
      await options.onAccessDenied(access as { outcome: 'denied'; reason: unknown });
      return;
    }
    if (access.outcome === 'indeterminate') {
      await options.onAccessIndeterminate(access as { outcome: 'indeterminate'; error?: unknown });
      return;
    }
    await options.onAccessAllowed();
    const builtRequest = await options.requestPromise;
    if (builtRequest.mode === 'create') {
      await service.startSession?.(builtRequest.request, {
        dispatchSource: options.dispatchSource,
      });
      return;
    }
    await service.continueSession?.(builtRequest.request, {
      dispatchSource: options.dispatchSource,
    });
  });
  return service;
};

type UserTurnSeed = {
  id: string;
  text: string;
  timestamp: string;
  status?: SessionHistoryInput['status'];
  read?: boolean;
  promptDelivery?: SessionHistoryInput['promptDelivery'];
  promptDeliveryRetryToken?: string;
  startedAt?: number;
  userTurnId?: string;
  role?: SessionHistoryInput['role'];
  endedAt?: number;
};

const turn = (seed: UserTurnSeed): SessionHistoryInput => ({
  id: seed.id,
  role: seed.role ?? 'user',
  items: [{ type: 'text', text: seed.text }] satisfies MessageContent[],
  timestamp: seed.timestamp,
  ...(seed.status ? { status: seed.status } : {}),
  ...(seed.read !== undefined ? { read: seed.read } : {}),
  ...(seed.promptDelivery ? { promptDelivery: seed.promptDelivery } : {}),
  ...(seed.promptDeliveryRetryToken
    ? { promptDeliveryRetryToken: seed.promptDeliveryRetryToken }
    : {}),
  ...(seed.startedAt !== undefined ? { startedAt: seed.startedAt } : {}),
  ...(seed.endedAt !== undefined ? { endedAt: seed.endedAt } : {}),
  ...(seed.userTurnId ? { userTurnId: seed.userTurnId } : {}),
  userId: USER_ID,
  fileDiff: [],
  inputConfig: { prompt: seed.text, cliType: 'builtin', agentType: 'codex' },
});

type QueueItem = {
  $cid: string;
  task: string;
  userId: string;
  userTurnId: string;
  timestamp: string;
  acpSessionConfig: { prompt: string; cliType: 'builtin'; agentType: 'codex' };
};

type FixtureOptions = {
  sessionId?: string;
  history?: SessionHistoryInput[];
  meta?: Partial<SessionMeta>;
  queue?: QueueItem[];
  clock: { now: number };
  beforeScan?: () => Promise<void>;
  recoverInterruptedPrompt?: SessionExecutionService['recoverInterruptedPrompt'];
  /**
   * Flock write time of `latestUserMsgId`, once that pointer is visible.
   * This is the machine clock of the write, not the phone's message timestamp.
   */
  pointerWrittenAtMs?: number;
  /**
   * Insert this row from the history-sync wait, after the first local read
   * has already missed it. Models a send whose payload arrives after startup.
   */
  deliverOnHistorySync?: SessionHistoryInput;
};

const createFixture = (options: FixtureOptions) => {
  const sessionId = (options.sessionId ?? 'session-stale') as SessionId;
  const roomId = `session-${sessionId}`;
  let history = [...(options.history ?? [])];
  const queue = [...(options.queue ?? [])];
  const meta = {
    id: sessionId,
    machineId: MACHINE_ID,
    userId: USER_ID,
    createdAt: new Date(options.clock.now).toISOString(),
    cliType: 'builtin' as const,
    agentType: 'codex',
    status: { type: 'idle' as const },
    ...options.meta,
  } as SessionMeta;

  const updateHistory = vi.fn(async (update: (prev: SessionHistoryInput[]) => SessionHistoryInput[]) => {
    history = update(history);
  });
  const startSession = vi.fn(async (request: { userTurnId?: string }) => {
    const userTurnId = request.userTurnId;
    if (!userTurnId) return;
    history = history.map((entry) =>
      entry.id === userTurnId && entry.role === 'user'
        ? {
            ...entry,
            status: 'handled' as const,
            promptDelivery: 'sent' as const,
            promptDeliveryRetryToken: undefined,
            read: true,
          }
        : entry
    );
    meta.lastHandledUserMsgId = userTurnId;
    if (meta.processingUserMsgId === userTurnId) {
      meta.processingUserMsgId = undefined;
    }
  });
  const continueSession = vi.fn(async () => {});

  const sessionDoc = {
    roomId,
    mirror: { subscribe: vi.fn(() => vi.fn()) },
    getMetaState: vi.fn(async () => meta),
    getHistory: vi.fn(async () => history),
    updateHistory,
    setStatus: vi.fn(async () => {}),
    waitForRemoteSync: vi.fn(async () => {}),
    waitUntilSynced: vi.fn(async () => {
      const late = options.deliverOnHistorySync;
      if (late && !history.some((entry) => entry.id === late.id)) {
        history.push(late);
      }
      return true;
    }),
    ensureDocRoomJoined: vi.fn(async () => {}),
    getDocRoomStatus: vi.fn(() => 'joined' as const),
    onDocRoomStatusChange: vi.fn(() => vi.fn()),
    rejoinDocRoom: vi.fn(async () => {}),
    popMessageQueue: vi.fn(async () => queue.shift() ?? null),
  };

  const upsertDocMeta = vi.fn(async (_roomId: string, patch: Partial<SessionMeta>) => {
    Object.assign(meta, patch);
  });

  const workspaceDocument = {
    repo: {
      getMeta: () => ({
        scan: vi.fn(async () => {
          await options.beforeScan?.();
          return [{ key: ['e', roomId], value: true }];
        }),
        getEntry: (key: readonly unknown[]) => {
          if (options.pointerWrittenAtMs === undefined) return undefined;
          if (key[2] !== 'latestUserMsgId') return undefined;
          if (typeof meta.latestUserMsgId !== 'string' || meta.latestUserMsgId.length === 0) {
            return undefined;
          }
          return {
            data: meta.latestUserMsgId,
            clock: { physicalTime: options.pointerWrittenAtMs },
          };
        },
      }),
      getDocMeta: vi.fn(async () => ({ meta })),
      upsertDocMeta,
      watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
    },
    getOrCreateSessionDoc: vi.fn(async () => sessionDoc),
    onMetaRoomSynced: vi.fn(() => vi.fn()),
    cleanSessionDoc: vi.fn(async () => {}),
  } as unknown as LoroDocumentManager;

  let bootstrapDone!: () => void;
  const bootstrap = new Promise<void>((resolve) => {
    bootstrapDone = resolve;
  });

  const watcher = new SessionDispatchWatcher({
    logger: createSilentLogger(),
    machineId: MACHINE_ID,
    workspaceId: 'workspace-1' as WorkspaceId,
    workspaceDocument,
    userResolver: createTestUserResolver(),
    executionService: addPreparedDispatchShim({
      getExecutionSnapshot: vi.fn(() => ({
        hasActiveTurn: false,
        hasBlockingPendingCreate: false,
        hasReusableSession: false,
      })),
      continueSession,
      startSession,
      cancelSession: vi.fn(async () => ({ success: true })),
      ...(options.recoverInterruptedPrompt
        ? { recoverInterruptedPrompt: options.recoverInterruptedPrompt }
        : {}),
    } as unknown as SessionExecutionService),
    canUseMachine: vi.fn(async () => ({ outcome: 'allowed' as const })),
    onStartupBootstrapComplete: () => bootstrapDone(),
    now: () => options.clock.now,
  } as WatcherDeps);

  const dispatchCount = () => startSession.mock.calls.length + continueSession.mock.calls.length;

  return {
    sessionId,
    watcher,
    meta,
    queue,
    bootstrap,
    updateHistory,
    upsertDocMeta,
    startSession,
    dispatchCount,
    readHistory: () => history,
  };
};

const failureNotices = (history: SessionHistoryInput[]) =>
  history.filter((entry) => {
    const item = entry.items?.[0] as
      | { type?: string; name?: string; meta?: { reason?: string; message?: string } }
      | undefined;
    return (
      item?.type === 'system_notice' &&
      item.name === 'chat_failed' &&
      item.meta?.reason === 'message_delivery_failed'
    );
  });

const userRows = (history: SessionHistoryInput[]) => history.filter((entry) => entry.role === 'user');

const noticeMessage = (entry: SessionHistoryInput): string => {
  const item = entry.items?.[0] as { meta?: { message?: string } } | undefined;
  return item?.meta?.message ?? '';
};

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
};

const iso = (ms: number) => new Date(ms).toISOString();

describe('stale backlog on the first look after startup', () => {
  it('does not run a user message that is already 45 minutes old, and marks it once', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-45';
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: turnId,
          text: '上线',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'pending',
          read: false,
        }),
        turn({
          id: 'turn-later-handled',
          text: 'later',
          timestamp: iso(clock.now - 10 * MINUTE),
          status: 'handled',
          read: true,
        }),
      ],
      meta: { latestUserMsgId: turnId },
    });

    await fixture.watcher.start();
    await fixture.bootstrap;

    const history = fixture.readHistory();
    const notices = failureNotices(history);
    expect(notices).toHaveLength(1);
    expect(history.findIndex((entry) => entry.id === turnId) + 1).toBe(
      history.findIndex((entry) => entry.id === notices[0]?.id)
    );
    expect(noticeMessage(notices[0]!)).toContain('没有自动执行');
    expect(noticeMessage(notices[0]!)).toContain('45');
    const row = history.find((entry) => entry.id === turnId);
    expect(row).toMatchObject({ status: 'failed', promptDelivery: 'not-sent' });
    expect(row?.promptDeliveryRetryToken).toEqual(expect.any(String));
    expect(userRows(history)).toHaveLength(2);
    await settle();
    expect(fixture.dispatchCount()).toBe(0);

    const writesAfterFirstLook = fixture.updateHistory.mock.calls.length;
    fixture.watcher.stop();
    const again = createFixture({
      clock,
      history: fixture.readHistory(),
      meta: { ...fixture.meta },
    });
    await again.watcher.start();
    await again.bootstrap;
    await settle();
    expect(failureNotices(again.readHistory())).toHaveLength(1);
    expect(again.updateHistory).not.toHaveBeenCalled();
    expect(again.dispatchCount()).toBe(0);
    expect(writesAfterFirstLook).toBeGreaterThan(0);
  });

  it('repairs a lost delivery marker without writing a second notice', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-marked';
    const first = createFixture({
      clock,
      history: [
        turn({
          id: turnId,
          text: 'old',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      meta: { latestUserMsgId: turnId },
    });
    await first.watcher.start();
    await first.bootstrap;
    expect(failureNotices(first.readHistory())).toHaveLength(1);
    first.watcher.stop();

    first.meta.lastMissingHistoryUserMsgId = undefined;
    const again = createFixture({
      clock,
      history: first.readHistory(),
      meta: { ...first.meta, lastMissingHistoryUserMsgId: undefined },
    });
    await again.watcher.start();
    await again.bootstrap;
    await settle();
    expect(failureNotices(again.readHistory())).toHaveLength(1);
    expect(again.updateHistory).not.toHaveBeenCalled();
    expect(again.dispatchCount()).toBe(0);
    expect(again.meta.lastMissingHistoryUserMsgId).toBe(turnId);
  });

  it('runs the resend of a stale message exactly once and does not add a second user row', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-resend';
    let releaseScan!: () => void;
    const scanHeld = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const fixture = createFixture({
      clock,
      beforeScan: () => scanHeld,
      history: [
        turn({
          id: turnId,
          text: '上线',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'failed',
          promptDelivery: 'not-sent',
          promptDeliveryRetryToken: 'retry-token-1',
          read: true,
        }),
        {
          id: `system-notice-stale-${turnId}`,
          role: 'system',
          timestamp: iso(clock.now),
          fileDiff: [],
          items: [
            {
              type: 'system_notice',
              name: 'chat_failed',
              meta: {
                reason: 'message_delivery_failed',
                message: '这是机器重启前的旧消息，已经隔了 45 分钟，没有自动执行。',
              },
            },
          ],
        },
      ],
      meta: {
        latestUserMsgId: turnId,
        lastMissingHistoryUserMsgId: turnId,
      },
    });

    await fixture.watcher.start();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const token = fixture.readHistory().find((entry) => entry.id === turnId)?.promptDeliveryRetryToken;
    await fixture.watcher.offerRpcTurn({
      sessionId: fixture.sessionId,
      userTurnId: turnId,
      userId: USER_ID,
      timestamp: iso(clock.now),
      inputConfig: { prompt: '上线' },
      retryHandoffToken: token,
    });
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    releaseScan();
    await fixture.bootstrap;
    await settle();
    expect(fixture.dispatchCount()).toBe(1);
    expect(fixture.startSession).toHaveBeenCalledWith(
      expect.objectContaining({ userTurnId: turnId }),
      expect.anything()
    );
    expect(userRows(fixture.readHistory())).toHaveLength(1);
    expect(failureNotices(fixture.readHistory())).toHaveLength(1);
    const row = fixture.readHistory().find((entry) => entry.id === turnId);
    expect(row).toMatchObject({ status: 'handled', promptDelivery: 'sent' });

    await fixture.watcher.enqueueSessionCheck(fixture.sessionId);
    await settle();
    expect(fixture.dispatchCount()).toBe(1);
    expect(userRows(fixture.readHistory())).toHaveLength(1);
  });

  it('runs a fresh message after a short restart', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-fresh';
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: turnId,
          text: 'fresh',
          timestamp: iso(clock.now - MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      meta: { latestUserMsgId: turnId },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    await settle();
    expect(fixture.dispatchCount()).toBe(1);
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
    expect(fixture.updateHistory).not.toHaveBeenCalled();
  });

  it('runs a message that arrives while the executor is up even if its timestamp is 3 hours behind', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [],
      meta: { latestUserMsgId: 'turn-old-handled', lastHandledUserMsgId: 'turn-old-handled' },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    expect(fixture.updateHistory).not.toHaveBeenCalled();

    const turnId = 'turn-slow-clock';
    fixture.readHistory().push(
      turn({
        id: turnId,
        text: 'slow clock',
        timestamp: iso(clock.now - 3 * 60 * MINUTE),
        status: 'pending',
        read: false,
      })
    );
    fixture.meta.latestUserMsgId = turnId;
    await fixture.watcher.enqueueSessionCheck(fixture.sessionId);
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    await settle();
    expect(fixture.dispatchCount()).toBe(1);
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
  });

  it('refuses a 45 minute pending row when the startup scan finishes before that session is first checked', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-after-scan';
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: turnId,
          text: 'lying there',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      pointerWrittenAtMs: clock.now - 5_000,
    });

    await fixture.watcher.start();
    await fixture.bootstrap;
    expect(fixture.dispatchCount()).toBe(0);
    expect(fixture.updateHistory).not.toHaveBeenCalled();

    fixture.meta.latestUserMsgId = turnId;
    await fixture.watcher.enqueueSessionCheck(fixture.sessionId);
    await settle();

    const history = fixture.readHistory();
    const notices = failureNotices(history);
    expect(fixture.dispatchCount()).toBe(0);
    expect(notices).toHaveLength(1);
    expect(noticeMessage(notices[0]!)).toContain('没有自动执行');
    expect(noticeMessage(notices[0]!)).toContain('45');
    expect(history.find((entry) => entry.id === turnId)).toMatchObject({
      status: 'failed',
      promptDelivery: 'not-sent',
    });
    expect(userRows(history)).toHaveLength(1);
  });

  it('runs a slow-clock send that syncs in after the scan even when the pointer clock predates this process', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-sync-after-start';
    const pending = turn({
      id: turnId,
      text: 'slow clock, just sent',
      timestamp: iso(clock.now - 45 * MINUTE),
      status: 'pending',
      read: false,
    });
    const fixture = createFixture({
      clock,
      history: [],
      pointerWrittenAtMs: clock.now - 5_000,
      deliverOnHistorySync: pending,
    });

    await fixture.watcher.start();
    await fixture.bootstrap;
    expect(fixture.dispatchCount()).toBe(0);

    fixture.meta.latestUserMsgId = turnId;
    await fixture.watcher.enqueueSessionCheck(fixture.sessionId);
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
    expect(userRows(fixture.readHistory())).toHaveLength(1);
  });

  it('runs a slow-clock message checked after the scan when the pointer was written after this process started', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-live-slow';
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: turnId,
          text: 'slow but live',
          timestamp: iso(clock.now - 3 * 60 * MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      pointerWrittenAtMs: clock.now + 1_000,
    });

    await fixture.watcher.start();
    await fixture.bootstrap;
    fixture.meta.latestUserMsgId = turnId;
    await fixture.watcher.enqueueSessionCheck(fixture.sessionId);
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
  });

  it('runs a message that is 29 minutes old and one that is exactly 30 minutes old', async () => {
    for (const ageMinutes of [29, 30]) {
      const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
      const turnId = `turn-${ageMinutes}`;
      const fixture = createFixture({
        sessionId: `session-${ageMinutes}`,
        clock,
        history: [
          turn({
            id: turnId,
            text: 'boundary',
            timestamp: iso(clock.now - ageMinutes * MINUTE),
            status: 'pending',
            read: false,
          }),
        ],
        meta: { latestUserMsgId: turnId },
      });
      await fixture.watcher.start();
      await fixture.bootstrap;
      await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
      expect(failureNotices(fixture.readHistory())).toHaveLength(0);
      fixture.watcher.stop();
    }
  });

  it('does not run a message that is 31 minutes old', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const turnId = 'turn-31';
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: turnId,
          text: 'boundary',
          timestamp: iso(clock.now - 31 * MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      meta: { latestUserMsgId: turnId },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await settle();
    expect(fixture.dispatchCount()).toBe(0);
    expect(failureNotices(fixture.readHistory())).toHaveLength(1);
    expect(noticeMessage(failureNotices(fixture.readHistory())[0]!)).toContain('31');
  });

  it('still runs a younger message that sits behind an older stale one', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: 'turn-old',
          text: 'old',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'pending',
          read: false,
        }),
        turn({
          id: 'turn-young',
          text: 'young',
          timestamp: iso(clock.now - 29 * MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      meta: { latestUserMsgId: 'turn-young' },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(fixture.startSession).toHaveBeenCalledWith(
      expect.objectContaining({ userTurnId: 'turn-young' }),
      expect.anything()
    );
    const oldRow = fixture.readHistory().find((entry) => entry.id === 'turn-old');
    expect(oldRow).toMatchObject({ status: 'failed', promptDelivery: 'not-sent' });
    expect(failureNotices(fixture.readHistory())).toHaveLength(1);
  });

  it('does not run a 45 minute queued message that is already waiting at first sight', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [],
      queue: [
        {
          $cid: 'queue-old',
          task: 'queued old',
          userId: USER_ID,
          userTurnId: 'queued-old',
          timestamp: iso(clock.now - 45 * MINUTE),
          acpSessionConfig: { prompt: 'queued old', cliType: 'builtin', agentType: 'codex' },
        },
      ],
      meta: { messageQueueUpdatedAt: 10, messageQueueCheckedAt: 1 },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await settle();
    expect(fixture.dispatchCount()).toBe(0);
    expect(fixture.queue).toHaveLength(0);
    const row = fixture.readHistory().find((entry) => entry.id === 'queued-old');
    expect(row).toMatchObject({ status: 'failed', promptDelivery: 'not-sent' });
    expect(failureNotices(fixture.readHistory())).toHaveLength(1);
    expect(userRows(fixture.readHistory())).toHaveLength(1);
  });

  it('runs a queued message that was waiting on a 40 minute turn in this process', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: 'turn-long',
          text: 'long',
          timestamp: iso(clock.now - MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      meta: { latestUserMsgId: 'turn-long' },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });

    clock.now += 40 * MINUTE;
    fixture.meta.lastHandledUserMsgId = 'turn-long';
    fixture.queue.push({
      $cid: 'queue-next',
      task: 'after long turn',
      userId: USER_ID,
      userTurnId: 'queued-next',
      timestamp: iso(clock.now - 40 * MINUTE),
      acpSessionConfig: { prompt: 'after long turn', cliType: 'builtin', agentType: 'codex' },
    });
    await fixture.watcher.enqueueSessionCheck(fixture.sessionId);
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(2), { timeout: 3_000 });
    await settle();
    expect(fixture.dispatchCount()).toBe(2);
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
    expect(fixture.startSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ userTurnId: 'queued-next' }),
      expect.anything()
    );
  });

  it('keeps the current recovery for an interrupted turn whose last activity is inside 30 minutes', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const retired = createFixture({
      sessionId: 'session-prompt-sent',
      clock,
      history: [
        turn({
          id: 'turn-sent',
          text: 'already handed off',
          timestamp: iso(clock.now - 2 * 60 * MINUTE),
          status: 'processing',
          promptDelivery: 'sent',
        }),
      ],
      meta: {
        latestUserMsgId: 'turn-sent',
        processingUserMsgId: 'turn-sent',
        lastRunningSeen: clock.now - 10 * MINUTE,
      },
      recoverInterruptedPrompt: vi.fn(async (_sessionId, sessionDoc, entry) => {
        if (entry.promptDelivery !== 'sent') return false;
        await sessionDoc.updateHistory((rows) =>
          rows.map((row) =>
            row.id === entry.id
              ? { ...row, status: 'failed' as const, promptDelivery: 'sent' as const }
              : row
          )
        );
        const current = await sessionDoc.getMetaState();
        if (current?.processingUserMsgId === entry.id) {
          current.lastHandledUserMsgId = entry.id;
          current.processingUserMsgId = undefined;
        }
        return true;
      }),
    });
    await retired.watcher.start();
    await retired.bootstrap;
    await settle();
    expect(retired.dispatchCount()).toBe(0);
    expect(failureNotices(retired.readHistory())).toHaveLength(0);
    expect(retired.readHistory().find((entry) => entry.id === 'turn-sent')?.status).toBe('failed');

    const rerun = createFixture({
      sessionId: 'session-prompt-not-sent',
      clock,
      history: [
        turn({
          id: 'turn-crash',
          text: 'crashed young',
          timestamp: iso(clock.now - 2 * 60 * MINUTE),
          status: 'processing',
        }),
      ],
      meta: {
        latestUserMsgId: 'turn-crash',
        processingUserMsgId: 'turn-crash',
        lastRunningSeen: clock.now - 10 * MINUTE,
      },
    });
    await rerun.watcher.start();
    await rerun.bootstrap;
    await vi.waitFor(() => expect(rerun.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(failureNotices(rerun.readHistory())).toHaveLength(0);
  });

  it('does not rerun an interrupted turn whose last activity is older than 30 minutes', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: 'turn-stuck',
          text: 'stuck',
          timestamp: iso(clock.now - 2 * 60 * MINUTE),
          status: 'processing',
          startedAt: clock.now - 31 * MINUTE,
        }),
      ],
      meta: {
        latestUserMsgId: 'turn-stuck',
        processingUserMsgId: 'turn-stuck',
        lastRunningSeen: clock.now - 31 * MINUTE,
      },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await settle();
    expect(fixture.dispatchCount()).toBe(0);
    const row = fixture.readHistory().find((entry) => entry.id === 'turn-stuck');
    expect(row).toMatchObject({ status: 'failed', promptDelivery: 'not-sent' });
    expect(failureNotices(fixture.readHistory())).toHaveLength(1);
  });

  it('still runs an interrupted turn when the user timestamp is old but the last activity is recent', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: 'turn-recent-activity',
          text: 'still working',
          timestamp: iso(clock.now - 2 * 60 * MINUTE),
          status: 'processing',
        }),
        turn({
          id: 'assistant-recent',
          text: 'partial',
          timestamp: iso(clock.now - 10 * MINUTE),
          role: 'assistant',
          userTurnId: 'turn-recent-activity',
          startedAt: clock.now - 10 * MINUTE,
        }),
      ],
      meta: {
        latestUserMsgId: 'turn-recent-activity',
        processingUserMsgId: 'turn-recent-activity',
        lastRunningSeen: clock.now - 10 * MINUTE,
      },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
  });

  it('does not turn a guide older than 30 minutes into an ordinary dispatch after restart', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const untouched = createFixture({
      sessionId: 'session-guide-untouched',
      clock,
      history: [
        turn({
          id: 'guide-old',
          text: 'steer',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'pending_apply',
        }),
      ],
      meta: {},
    });
    await untouched.watcher.start();
    await untouched.bootstrap;
    await settle();
    expect(untouched.dispatchCount()).toBe(0);
    expect(untouched.updateHistory).not.toHaveBeenCalled();
    expect(failureNotices(untouched.readHistory())).toHaveLength(0);

    const reaimed = createFixture({
      sessionId: 'session-guide-reaimed',
      clock,
      history: [
        turn({
          id: 'guide-reaimed',
          text: 'steer',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'pending_apply',
        }),
      ],
      meta: { latestUserMsgId: 'guide-reaimed' },
    });
    await reaimed.watcher.start();
    await reaimed.bootstrap;
    await settle();
    expect(reaimed.dispatchCount()).toBe(0);
    expect(reaimed.readHistory().find((entry) => entry.id === 'guide-reaimed')).toMatchObject({
      status: 'failed',
      promptDelivery: 'not-sent',
    });
    expect(failureNotices(reaimed.readHistory())).toHaveLength(1);

    const young = createFixture({
      sessionId: 'session-guide-young',
      clock,
      history: [
        turn({
          id: 'guide-young',
          text: 'steer',
          timestamp: iso(clock.now - 10 * MINUTE),
          status: 'pending_apply',
        }),
      ],
      meta: { latestUserMsgId: 'guide-young' },
    });
    await young.watcher.start();
    await young.bootstrap;
    await vi.waitFor(() => expect(young.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(failureNotices(young.readHistory())).toHaveLength(0);
  });

  it('writes nothing when the session has no stale backlog', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: 'turn-done',
          text: 'done',
          timestamp: iso(clock.now - 2 * 60 * MINUTE),
          status: 'handled',
          read: true,
        }),
      ],
      meta: {
        latestUserMsgId: 'turn-done',
        lastHandledUserMsgId: 'turn-done',
        messageQueueUpdatedAt: 4,
        messageQueueCheckedAt: 4,
      },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await settle();
    expect(fixture.updateHistory).not.toHaveBeenCalled();
    expect(fixture.upsertDocMeta).not.toHaveBeenCalled();
    expect(fixture.dispatchCount()).toBe(0);
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
  });

  it('does not mark a session that belongs to another machine', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: 'turn-foreign',
          text: 'foreign',
          timestamp: iso(clock.now - 45 * MINUTE),
          status: 'pending',
          read: false,
        }),
      ],
      meta: { machineId: 'machine-other', latestUserMsgId: 'turn-foreign' },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await settle();
    expect(fixture.updateHistory).not.toHaveBeenCalled();
    expect(fixture.dispatchCount()).toBe(0);
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
  });

  it('still runs a legacy unread row and a pointer-only row when they are young, and holds them when they are old', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const oldLegacy = createFixture({
      sessionId: 'session-legacy-old',
      clock,
      history: [
        turn({
          id: 'legacy-old',
          text: 'legacy',
          timestamp: iso(clock.now - 45 * MINUTE),
          read: false,
        }),
      ],
      meta: { latestUserMsgId: 'legacy-old' },
    });
    await oldLegacy.watcher.start();
    await oldLegacy.bootstrap;
    await settle();
    expect(oldLegacy.dispatchCount()).toBe(0);
    expect(oldLegacy.readHistory().find((entry) => entry.id === 'legacy-old')).toMatchObject({
      status: 'failed',
      promptDelivery: 'not-sent',
    });

    const oldPointer = createFixture({
      sessionId: 'session-pointer-old',
      clock,
      history: [
        {
          id: 'pointer-old',
          role: 'user',
          items: [{ type: 'text', text: 'pointer' }],
          timestamp: iso(clock.now - 45 * MINUTE),
          userId: USER_ID,
          fileDiff: [],
        },
      ],
      meta: { latestUserMsgId: 'pointer-old' },
    });
    await oldPointer.watcher.start();
    await oldPointer.bootstrap;
    await settle();
    expect(oldPointer.dispatchCount()).toBe(0);
    expect(failureNotices(oldPointer.readHistory())).toHaveLength(1);

    const youngPointer = createFixture({
      sessionId: 'session-pointer-young',
      clock,
      history: [
        {
          id: 'pointer-young',
          role: 'user',
          items: [{ type: 'text', text: 'pointer' }],
          timestamp: iso(clock.now - MINUTE),
          userId: USER_ID,
          fileDiff: [],
        },
      ],
      meta: { latestUserMsgId: 'pointer-young' },
    });
    await youngPointer.watcher.start();
    await youngPointer.bootstrap;
    await vi.waitFor(() => expect(youngPointer.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(failureNotices(youngPointer.readHistory())).toHaveLength(0);
  });

  it('runs a pending row whose timestamp cannot be parsed', async () => {
    const clock = { now: Date.parse('2026-12-08T12:00:00.000Z') };
    const fixture = createFixture({
      clock,
      history: [
        turn({
          id: 'turn-bad-clock',
          text: 'unparsed',
          timestamp: 'not-a-date',
          status: 'pending',
          read: false,
        }),
      ],
      meta: { latestUserMsgId: 'turn-bad-clock' },
    });
    await fixture.watcher.start();
    await fixture.bootstrap;
    await vi.waitFor(() => expect(fixture.dispatchCount()).toBe(1), { timeout: 3_000 });
    expect(failureNotices(fixture.readHistory())).toHaveLength(0);
  });
});
