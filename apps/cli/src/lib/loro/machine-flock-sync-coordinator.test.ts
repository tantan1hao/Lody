import { describe, expect, it, vi } from 'vitest';
import type { LoroRepo } from 'loro-repo';
import type { MachineId, WorkspaceId } from '@lody/shared';
import { MachineFlockSyncCoordinator } from './machine-flock-sync-coordinator';

const noopLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

const makeCoordinator = (syncOnce: () => Promise<unknown>) => {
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
  const openFlockDoc = vi.fn(async () => ({
    flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
    syncOnce: vi.fn(syncOnce),
    joinRoom,
  }));
  const coordinator = new MachineFlockSyncCoordinator({
    repo: { openFlockDoc } as unknown as LoroRepo,
    workspaceId: 'workspace-1' as WorkspaceId,
    logger: noopLogger as never,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 2,
    random: () => 0.5,
  });
  return coordinator;
};

describe('MachineFlockSyncCoordinator sync confirmation', () => {
  it('confirms only a non-empty ok report', async () => {
    const coordinator = makeCoordinator(async () => ({
      ok: true,
      transports: [{ transportId: 'streams', ok: true, failures: [] }],
    }));
    const machineId = 'machine-1' as MachineId;
    coordinator.markDirty(machineId, { scheduleRetry: false });
    await expect(coordinator.syncNow(machineId, { scheduleRetry: false })).resolves.toBe(true);
    await coordinator.cleanUp();
  });

  it('treats a zero-transport (offline) resolve as unconfirmed and keeps the doc dirty', async () => {
    // A vacuous resolve with no attached transports must never count as cloud
    // confirmation — that lie was exactly the "offline claimed as synced"
    // failure class this migration removes.
    const coordinator = makeCoordinator(async () => ({ ok: true, transports: [] }));
    const machineId = 'machine-1' as MachineId;
    coordinator.markDirty(machineId, { scheduleRetry: false });
    await expect(coordinator.syncNow(machineId, { scheduleRetry: false })).resolves.toBe(false);
    // Still dirty: a later retryDirtyNow (fired on meta-room-synced after the
    // transport attaches) re-attempts this doc.
    const retried = vi.spyOn(coordinator, 'syncNow');
    coordinator.retryDirtyNow('meta-room-synced');
    expect(retried).toHaveBeenCalledWith(
      machineId,
      expect.objectContaining({ reason: 'meta-room-synced' })
    );
    await coordinator.cleanUp();
  });
});

describe('MachineFlockSyncCoordinator frozen-append diagnostic notification', () => {
  const makeCoordinatorWithRebuild = (rebuildRoomSession: () => Promise<void>) => {
    const binding = {
      transportId: 'streams',
      status: 'joined' as const,
      onStatusChange: vi.fn(() => vi.fn()),
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: vi.fn(async () => {}),
      rejoin: vi.fn(async () => {}),
    };
    const openFlockDoc = vi.fn(async () => ({
      flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
      syncOnce: vi.fn(async () => ({
        ok: true,
        transports: [{ transportId: 'streams', ok: true, failures: [] }],
      })),
      joinRoom: vi.fn(async () => ({
        unsubscribe: vi.fn(),
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced: vi.fn(async () => {}),
        transportIds: () => ['streams'],
        subscription: () => binding,
        subscriptions: () => [binding],
        status: 'joined' as const,
        onStatusChange: vi.fn(() => vi.fn()),
        rejoin: vi.fn(async () => {}),
      })),
    }));
    const coordinator = new MachineFlockSyncCoordinator({
      repo: { openFlockDoc } as unknown as LoroRepo,
      workspaceId: 'workspace-1' as WorkspaceId,
      logger: noopLogger as never,
      retryBaseDelayMs: 10_000,
      retryMaxDelayMs: 20_000,
      random: () => 0.5,
      rebuildRoomSession,
    });
    return coordinator;
  };

  const WEDGE_DOC = 'workspace-1:mf:machine-1';
  const WEDGE_DETAIL = 'direct local append must be finalized before pending append';

  it('rebuilds the doc room session when the diagnostic channel reports the wedge', async () => {
    const rebuildRoomSession = vi.fn(async () => {});
    const coordinator = makeCoordinatorWithRebuild(rebuildRoomSession);

    await coordinator.notifyFrozenAppendDetected(WEDGE_DOC, WEDGE_DETAIL);

    expect(rebuildRoomSession).toHaveBeenCalledWith(WEDGE_DOC);
    expect(coordinator.getSelfHealStats().detected).toBe(1);
    expect(coordinator.getSelfHealStats().rebuilds).toBe(1);
    await coordinator.cleanUp();
  });

  it('ignores doc ids from a foreign workspace', async () => {
    const rebuildRoomSession = vi.fn(async () => {});
    const coordinator = makeCoordinatorWithRebuild(rebuildRoomSession);

    await coordinator.notifyFrozenAppendDetected('other:mf:machine-1', WEDGE_DETAIL);

    expect(rebuildRoomSession).not.toHaveBeenCalled();
    await coordinator.cleanUp();
  });

  it('spaces repeat detections with the rebuild backoff', async () => {
    const rebuildRoomSession = vi.fn(async () => {});
    const coordinator = makeCoordinatorWithRebuild(rebuildRoomSession);

    await coordinator.notifyFrozenAppendDetected(WEDGE_DOC, WEDGE_DETAIL);
    await coordinator.notifyFrozenAppendDetected(WEDGE_DOC, WEDGE_DETAIL);

    expect(rebuildRoomSession).toHaveBeenCalledTimes(1);
    await coordinator.cleanUp();
  });

  it('drains its own in-flight sync before the diagnostic-triggered rebuild', async () => {
    const rebuildRoomSession = vi.fn(async () => {});
    let releaseSync: ((value: unknown) => void) | undefined;
    const binding = {
      transportId: 'streams',
      status: 'joined' as const,
      onStatusChange: vi.fn(() => vi.fn()),
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: vi.fn(async () => {}),
      rejoin: vi.fn(async () => {}),
    };
    const openFlockDoc = vi.fn(async () => ({
      flock: { scan: vi.fn(() => []), subscribe: vi.fn(() => vi.fn()) },
      syncOnce: vi.fn(
        () =>
          new Promise((resolve) => {
            releaseSync = resolve;
          })
      ),
      joinRoom: vi.fn(async () => ({
        unsubscribe: vi.fn(),
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced: vi.fn(async () => {}),
        transportIds: () => ['streams'],
        subscription: () => binding,
        subscriptions: () => [binding],
        status: 'joined' as const,
        onStatusChange: vi.fn(() => vi.fn()),
        rejoin: vi.fn(async () => {}),
      })),
    }));
    const coordinator = new MachineFlockSyncCoordinator({
      repo: { openFlockDoc } as unknown as LoroRepo,
      workspaceId: 'workspace-1' as WorkspaceId,
      logger: noopLogger as never,
      retryBaseDelayMs: 10_000,
      retryMaxDelayMs: 20_000,
      random: () => 0.5,
      rebuildRoomSession,
    });

    const syncPromise = coordinator.syncNow('machine-1' as MachineId, {
      scheduleRetry: false,
    });
    await vi.waitFor(() => expect(releaseSync).toBeDefined());

    const notifyPromise = coordinator.notifyFrozenAppendDetected(WEDGE_DOC, WEDGE_DETAIL);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The rebuild waits for the coordinator's own sync instead of racing it.
    expect(rebuildRoomSession).not.toHaveBeenCalled();

    releaseSync?.({
      ok: true,
      transports: [{ transportId: 'streams', ok: true, failures: [] }],
    });
    await syncPromise;
    await notifyPromise;
    expect(rebuildRoomSession).toHaveBeenCalledWith(WEDGE_DOC);
    await coordinator.cleanUp();
  });
});
