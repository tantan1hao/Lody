import { describe, expect, it, vi } from 'vitest';
import type { LoroRepo } from 'loro-repo';
import type { MachineId, WorkspaceId } from '@lody/shared';
import {
  FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES,
  MachineFlockSyncCoordinator,
} from './machine-flock-sync-coordinator';
import {
  isFrozenLocalAppendSyncError,
  reportHasFrozenLocalAppendFailure,
} from './streams-session-self-heal';

const WEDGE = 'pending local append must be finalized before direct append';
const PLAIN_SYNC = 'Streams sync failed: internal_error';
const PLAIN_JOIN = 'Streams join failed: internal_error';

const machineId = 'machine-1' as MachineId;
const otherMachineId = 'machine-2' as MachineId;

const makeLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const makeCoordinator = (args: {
  syncOnce: () => Promise<unknown>;
  rebuild?: (docId: string) => Promise<void>;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}) => {
  const logger = makeLogger();
  const binding = {
    transportId: 'streams',
    status: 'joined' as const,
    onStatusChange: vi.fn(() => vi.fn()),
    firstSyncedWithRemote: Promise.resolve(),
    waitUntilSynced: vi.fn(async () => {}),
    rejoin: vi.fn(async () => {}),
  };
  const joinRoom = vi.fn(async () => ({
    unsubscribe: vi.fn(),
    firstSyncedWithRemote: Promise.resolve(),
    waitUntilSynced: vi.fn(async () => {}),
    transportIds: () => ['streams'],
    subscription: () => binding,
    subscriptions: () => [binding],
    status: 'joined' as const,
    onStatusChange: vi.fn(() => vi.fn()),
    rejoin: vi.fn(async () => {}),
  }));
  const syncOnce = vi.fn(args.syncOnce);
  const rebuild = vi.fn(args.rebuild ?? (async () => {}));
  const coordinator = new MachineFlockSyncCoordinator({
    repo: {
      openFlockDoc: vi.fn(async () => ({ flock: {}, syncOnce, joinRoom })),
    } as unknown as LoroRepo,
    workspaceId: 'workspace-1' as WorkspaceId,
    logger: logger as never,
    retryBaseDelayMs: args.retryBaseDelayMs ?? 1,
    retryMaxDelayMs: args.retryMaxDelayMs ?? 2,
    random: () => 0.5,
    rebuildRoomSession: rebuild,
    uptimeMs: () => 60 * 60_000,
  });
  return { coordinator, rebuild, syncOnce };
};

const failedReport = (message: string) => ({
  ok: false,
  transports: [
    {
      transportId: 'streams',
      ok: false,
      failures: [{ kind: 'flock-doc', id: 'd', error: new Error(message) }],
    },
  ],
});

describe('frozen-append self-heal convergence', () => {
  it('does not treat a plain Streams internal_error as a frozen wedge and does not rebuild', async () => {
    for (const message of [PLAIN_SYNC, PLAIN_JOIN]) {
      expect(isFrozenLocalAppendSyncError(new Error(message))).toBe(false);
      expect(reportHasFrozenLocalAppendFailure(failedReport(message))).toBe(false);
    }

    for (const message of [PLAIN_SYNC, PLAIN_JOIN]) {
      const thrown = makeCoordinator({
        syncOnce: async () => {
          throw new Error(message);
        },
      });
      thrown.coordinator.markDirty(machineId);
      await vi.waitFor(() => expect(thrown.syncOnce.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(thrown.rebuild).not.toHaveBeenCalled();
      await thrown.coordinator.cleanUp();

      const reported = makeCoordinator({
        syncOnce: async () => failedReport(message),
      });
      reported.coordinator.markDirty(machineId);
      await vi.waitFor(() => expect(reported.syncOnce.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(reported.rebuild).not.toHaveBeenCalled();
      await reported.coordinator.cleanUp();
    }
  });

  it('still rebuilds when the frozen-append sentence is present', async () => {
    expect(isFrozenLocalAppendSyncError(new Error(WEDGE))).toBe(true);
    expect(isFrozenLocalAppendSyncError(new Error(PLAIN_SYNC, { cause: new Error(WEDGE) }))).toBe(
      true
    );
    expect(reportHasFrozenLocalAppendFailure(failedReport(WEDGE))).toBe(true);
    expect(reportHasFrozenLocalAppendFailure(failedReport(PLAIN_JOIN))).toBe(false);

    const okReport = {
      ok: true,
      transports: [{ transportId: 'streams', ok: true, failures: [] }],
    };
    let thrownCalls = 0;
    const thrown = makeCoordinator({
      syncOnce: async () => {
        thrownCalls += 1;
        if (thrownCalls === 1) {
          throw new Error(PLAIN_SYNC, { cause: new Error(WEDGE) });
        }
        return okReport;
      },
    });
    thrown.coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() => expect(thrown.rebuild).toHaveBeenCalledTimes(1));
    expect(thrown.rebuild).toHaveBeenCalledWith(expect.stringContaining('machine-1'));
    await thrown.coordinator.cleanUp();

    let reportedCalls = 0;
    const reported = makeCoordinator({
      syncOnce: async () => {
        reportedCalls += 1;
        if (reportedCalls === 1) {
          return failedReport(WEDGE);
        }
        return okReport;
      },
    });
    reported.coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() => expect(reported.rebuild).toHaveBeenCalledTimes(1));
    await reported.coordinator.cleanUp();
  });

  it('backs off rebuilds of one document and stays within the consecutive-failure cap', async () => {
    vi.useFakeTimers();
    try {
      const baseDelayMs = 1_000;
      const { coordinator, rebuild } = makeCoordinator({
        syncOnce: async () => {
          throw new Error(WEDGE);
        },
        retryBaseDelayMs: baseDelayMs,
        retryMaxDelayMs: 60_000,
      });
      const rebuildsFor = (id: string) =>
        rebuild.mock.calls.filter((call) => String(call[0]).includes(id)).length;

      coordinator.markDirty(machineId, { scheduleRetry: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(rebuildsFor('machine-1')).toBe(1);

      await coordinator.syncNow(otherMachineId, { scheduleRetry: false });
      expect(rebuildsFor('machine-2')).toBe(1);
      expect(rebuildsFor('machine-1')).toBe(1);

      await coordinator.syncNow(machineId, { scheduleRetry: false });
      expect(rebuildsFor('machine-1')).toBe(1);

      await vi.advanceTimersByTimeAsync(baseDelayMs - 1);
      expect(rebuildsFor('machine-1')).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(rebuildsFor('machine-1')).toBe(2);

      await vi.advanceTimersByTimeAsync(baseDelayMs);
      expect(rebuildsFor('machine-1')).toBe(2);
      await vi.advanceTimersByTimeAsync(baseDelayMs);
      expect(rebuildsFor('machine-1')).toBe(3);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(rebuildsFor('machine-1')).toBe(FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES);
      expect(rebuildsFor('machine-2')).toBeLessThanOrEqual(
        FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES
      );

      await coordinator.cleanUp();
    } finally {
      vi.useRealTimers();
    }
  });
});
