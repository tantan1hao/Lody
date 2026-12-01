import { describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import { createFlockAdapter } from '@loro-dev/streams-crdt/flock';
import type { LoroRepo } from 'loro-repo';
import type { MachineId, WorkspaceId } from '@lody/shared';
import {
  isFrozenLocalAppendSyncError,
  rebuildFlockDocStreamsSession,
  reportHasFrozenLocalAppendFailure,
  StreamsSessionRebuildUnsupportedError,
} from './streams-session-self-heal';
import {
  FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES,
  MachineFlockSyncCoordinator,
} from './machine-flock-sync-coordinator';

const SANITIZED = 'Streams sync failed: internal_error';
const RAW = 'pending local append must be finalized before direct append';

const makeLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

class FakeRepoTransportError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message);
    this.name = 'RepoTransportError';
  }
}

describe('isFrozenLocalAppendSyncError', () => {
  it('matches only the raw streams-crdt guard message', () => {
    expect(isFrozenLocalAppendSyncError(new Error(RAW))).toBe(true);
    expect(
      isFrozenLocalAppendSyncError(
        new Error('direct local append must be finalized before pending append')
      )
    ).toBe(true);
    expect(isFrozenLocalAppendSyncError(new Error('wrapper', { cause: new Error(RAW) }))).toBe(
      true
    );
    expect(isFrozenLocalAppendSyncError(new FakeRepoTransportError(SANITIZED, 'internal'))).toBe(
      false
    );
  });

  it('matches a sync report only when a failure carries the frozen-append sentence', () => {
    const report = (message: string) => ({
      ok: false,
      transports: [
        {
          transportId: 'streams',
          ok: false,
          failures: [{ kind: 'flock-doc', id: 'd', error: new Error(message) }],
        },
      ],
    });
    expect(reportHasFrozenLocalAppendFailure(report(RAW))).toBe(true);
    expect(reportHasFrozenLocalAppendFailure(report(SANITIZED))).toBe(false);
  });

  it('ignores retriable and unrelated failures', () => {
    expect(isFrozenLocalAppendSyncError(new Error('Streams sync failed'))).toBe(false);
    expect(isFrozenLocalAppendSyncError(new Error('Streams join failed: internal_error'))).toBe(
      false
    );
    expect(isFrozenLocalAppendSyncError(new Error('Streams sync failed: network_error'))).toBe(
      false
    );
    expect(
      isFrozenLocalAppendSyncError(new Error('Streams sync failed: payload_protection_error'))
    ).toBe(false);
    expect(
      isFrozenLocalAppendSyncError(new Error('Timeout waiting for machine Flock doc sync'))
    ).toBe(false);
    expect(isFrozenLocalAppendSyncError(undefined)).toBe(false);
  });
});

describe('rebuildFlockDocStreamsSession', () => {
  const makeRepo = (restart: () => Promise<void>) => {
    const calls: string[] = [];
    const adapter = {
      restartRoomSessions: vi.fn(async (rooms: unknown) => {
        calls.push(`restart:${JSON.stringify(rooms)}`);
        await restart();
      }),
    };
    const syncRunner = {
      detachRoomsForResource: vi.fn(async (kind: string, id: string) => {
        calls.push(`detach:${kind}:${id}`);
        return async () => {
          calls.push('rebind');
        };
      }),
    };
    const repo = {
      getTransportAdapter: vi.fn(() => adapter),
      syncRunner,
    } as unknown as LoroRepo;
    return { repo, calls };
  };

  it('detaches the rooms, restarts only that flock session, then rebinds', async () => {
    const { repo, calls } = makeRepo(async () => {});
    await rebuildFlockDocStreamsSession(repo, 'flock-1');
    expect(calls).toEqual([
      'detach:flock-doc:flock-1',
      'restart:[{"kind":"flock","flockDocId":"flock-1"}]',
      'rebind',
    ]);
  });

  it('rebinds even when the session is busy and the restart rejects', async () => {
    const { repo, calls } = makeRepo(async () => {
      throw new Error('room restart requires idle session');
    });
    await expect(rebuildFlockDocStreamsSession(repo, 'flock-1')).rejects.toThrow('idle session');
    expect(calls.at(-1)).toBe('rebind');
  });

  it('retries through transient active-room restart refusals before failing', async () => {
    let attempts = 0;
    const { repo } = makeRepo(async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error(
          'Cannot restart an active Streams room session; drain and release all room operations first'
        );
      }
    });
    await rebuildFlockDocStreamsSession(repo, 'flock-1');
    expect(attempts).toBe(3);
  });

  it('refuses instead of guessing when loro-repo internals are missing', async () => {
    const repo = {
      getTransportAdapter: () => ({ restartRoomSessions: async () => {} }),
    } as unknown as LoroRepo;
    await expect(rebuildFlockDocStreamsSession(repo, 'flock-1')).rejects.toBeInstanceOf(
      StreamsSessionRebuildUnsupportedError
    );
    const noTransport = { getTransportAdapter: () => undefined } as unknown as LoroRepo;
    await expect(rebuildFlockDocStreamsSession(noTransport, 'flock-1')).rejects.toBeInstanceOf(
      StreamsSessionRebuildUnsupportedError
    );
  });
});

describe('fresh Streams session keeps unsent local ops', () => {
  it('a new flock adapter re-exports ops the server never acknowledged', () => {
    // The old session froze this batch and never got an ack, so the durable
    // cursor's serverLowerBoundVersion still predates it. A rebuilt session
    // runs exportUpdates(serverLowerBoundVersion) on its initial join; the
    // op must be in that export.
    const flock = new Flock('cli-peer');
    flock.put(['acked'], 1);
    flock.commit();
    const oldAdapter = createFlockAdapter(flock);
    const acked = oldAdapter.exportUpdates({});
    const serverLowerBoundVersion = acked?.version ?? {};

    flock.put(['frozen-never-acked'], 'hello');
    flock.commit();
    // Old session exported (froze) it and then wedged.
    expect(oldAdapter.exportUpdates(serverLowerBoundVersion)?.updates.length).toBeGreaterThan(0);

    const rebuiltAdapter = createFlockAdapter(flock);
    const reexported = rebuiltAdapter.exportUpdates(serverLowerBoundVersion);
    const cloud = new Flock('cloud-peer');
    for (const update of acked?.updates ?? []) {
      cloud.importJson(JSON.parse(new TextDecoder().decode(update)));
    }
    for (const update of reexported?.updates ?? []) {
      cloud.importJson(JSON.parse(new TextDecoder().decode(update)));
    }
    cloud.commit();
    expect(cloud.get(['frozen-never-acked'])).toBe('hello');
    expect(cloud.get(['acked'])).toBe(1);
  });
});

describe('MachineFlockSyncCoordinator frozen-append self-heal', () => {
  const machineId = 'machine-1' as MachineId;
  const okReport = { ok: true, transports: [{ transportId: 'streams', ok: true, failures: [] }] };

  const makeCoordinator = (args: {
    syncOnce: () => Promise<unknown>;
    rebuild?: (docId: string) => Promise<void>;
    onSelfHealExhausted?: (escalation: unknown) => void;
    uptimeMs?: number;
  }) => {
    const logger = makeLogger();
    const unsubscribe = vi.fn();
    const binding = {
      transportId: 'streams',
      status: 'joined' as const,
      onStatusChange: vi.fn(() => vi.fn()),
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: vi.fn(async () => {}),
      rejoin: vi.fn(async () => {}),
    };
    const joinRoom = vi.fn(async () => ({
      unsubscribe,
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
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 2,
      random: () => 0.5,
      rebuildRoomSession: rebuild,
      onSelfHealExhausted: args.onSelfHealExhausted,
      uptimeMs: () => args.uptimeMs ?? 60 * 60_000,
    });
    return { coordinator, logger, syncOnce, rebuild, joinRoom, unsubscribe };
  };

  const logLines = (logger: ReturnType<typeof makeLogger>) =>
    [...logger.info.mock.calls, ...logger.warn.mock.calls].map((call) => String(call[0]));

  it('rebuilds the session once, then verifies on the next sync and counts a success', async () => {
    let calls = 0;
    const { coordinator, logger, rebuild, joinRoom, unsubscribe } = makeCoordinator({
      syncOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error(RAW);
        return okReport;
      },
    });
    coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() => expect(coordinator.getSelfHealStats().succeeded).toBe(1));
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(rebuild).toHaveBeenCalledWith(expect.stringContaining('machine-1'));
    // Our own lease was dropped before the rebuild and rejoined after.
    expect(unsubscribe).toHaveBeenCalled();
    expect(joinRoom.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(coordinator.getSelfHealStats()).toMatchObject({
      detected: 1,
      rebuilds: 1,
      succeeded: 1,
      failed: 0,
      escalations: 0,
    });
    const lines = logLines(logger);
    expect(lines.some((l) => l.includes('[selfheal-frozen-append] event=detected'))).toBe(true);
    expect(lines.some((l) => l.includes('[selfheal-frozen-append] event=rebuilt'))).toBe(true);
    expect(lines.some((l) => l.includes('[selfheal-frozen-append] event=succeeded'))).toBe(true);
    await coordinator.cleanUp();
  });

  it('does not self-heal ordinary network or timeout failures', async () => {
    let calls = 0;
    const { coordinator, rebuild } = makeCoordinator({
      syncOnce: async () => {
        calls += 1;
        if (calls === 1) throw new FakeRepoTransportError('Streams sync failed', 'network');
        return okReport;
      },
    });
    coordinator.markDirty(machineId);
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    expect(rebuild).not.toHaveBeenCalled();
    expect(coordinator.getSelfHealStats().detected).toBe(0);
    await coordinator.cleanUp();
  });

  it(`escalates to a process restart once after ${FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES} failed self-heals`, async () => {
    const onSelfHealExhausted = vi.fn();
    const { coordinator, logger, rebuild } = makeCoordinator({
      syncOnce: async () => {
        throw new Error(RAW);
      },
      onSelfHealExhausted,
    });
    coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() => expect(onSelfHealExhausted).toHaveBeenCalledTimes(1));
    expect(rebuild).toHaveBeenCalledTimes(FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES);
    expect(onSelfHealExhausted.mock.calls[0]?.[0]).toMatchObject({
      machineId,
      consecutiveFailures: FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES,
    });
    // Keep retrying a little: no more rebuilds and no second escalation.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rebuild).toHaveBeenCalledTimes(FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES);
    expect(onSelfHealExhausted).toHaveBeenCalledTimes(1);
    expect(coordinator.getSelfHealStats()).toMatchObject({
      failed: FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES,
      succeeded: 0,
      escalations: 1,
    });
    expect(
      logLines(logger).some((l) =>
        l.includes('[selfheal-frozen-append] event=escalate-process-restart')
      )
    ).toBe(true);
    await coordinator.cleanUp();
  });

  it('counts a rebuild that throws as a failed self-heal', async () => {
    const onSelfHealExhausted = vi.fn();
    const { coordinator, rebuild } = makeCoordinator({
      syncOnce: async () => {
        throw new Error(RAW);
      },
      rebuild: async () => {
        throw new Error('room restart requires idle session');
      },
      onSelfHealExhausted,
    });
    coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() => expect(onSelfHealExhausted).toHaveBeenCalledTimes(1));
    expect(rebuild).toHaveBeenCalledTimes(FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES);
    expect(coordinator.getSelfHealStats().rebuildErrors).toBe(
      FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES
    );
    await coordinator.cleanUp();
  });

  it('never restarts a young process or one without a supervised restart handler', async () => {
    const onSelfHealExhausted = vi.fn();
    const young = makeCoordinator({
      syncOnce: async () => {
        throw new Error(RAW);
      },
      onSelfHealExhausted,
      uptimeMs: 1_000,
    });
    young.coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() =>
      expect(logLines(young.logger).some((l) => l.includes('event=exhausted-no-restart'))).toBe(
        true
      )
    );
    expect(onSelfHealExhausted).not.toHaveBeenCalled();
    await young.coordinator.cleanUp();

    const unsupervised = makeCoordinator({
      syncOnce: async () => {
        throw new Error(RAW);
      },
    });
    unsupervised.coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() =>
      expect(
        logLines(unsupervised.logger).some((l) => l.includes('cause=no-supervised-restart'))
      ).toBe(true)
    );
    await unsupervised.coordinator.cleanUp();
  });

  it('resets the failure streak after a successful heal', async () => {
    let calls = 0;
    const onSelfHealExhausted = vi.fn();
    const { coordinator, rebuild } = makeCoordinator({
      // fail, fail (verification fails once), ok, then wedge again later.
      syncOnce: async () => {
        calls += 1;
        if (calls <= 2) throw new Error(RAW);
        return okReport;
      },
      onSelfHealExhausted,
    });
    coordinator.markDirty(machineId, { scheduleRetry: false });
    await vi.waitFor(() => expect(coordinator.getSelfHealStats().succeeded).toBe(1));
    expect(rebuild).toHaveBeenCalledTimes(2);
    expect(coordinator.getSelfHealStats().failed).toBe(1);
    expect(onSelfHealExhausted).not.toHaveBeenCalled();
    await coordinator.cleanUp();
  });
});
