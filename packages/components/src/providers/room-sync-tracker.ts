import type { RepoTransportRoomStatus } from 'loro-repo';
import { redactSensitiveTokens } from '@lody/shared';
import type { RoomSyncRecovery, RoomSyncState } from '@/lib/room-sync-state';

/**
 * Minimal structural surface a tracker observes: satisfied by both the
 * aggregate `TransportSubscription` (single-routed rooms) and the
 * per-transport `RepoTransportRoomSubscription` binding (the required source
 * on dual-homed rooms, where the aggregate members throw).
 */
export type TrackedRoomSubscription = {
  readonly status: RepoTransportRoomStatus;
  readonly onStatusChange: (listener: (status: RepoTransportRoomStatus) => void) => () => void;
  readonly firstSyncedWithRemote: Promise<void>;
};

const isTerminalRoomStatus = (status: RepoTransportRoomStatus | null): boolean =>
  status === 'disconnected' || status === 'error';

const isReconnectStatus = (status: RepoTransportRoomStatus | null): boolean =>
  status === 'connecting' || status === 'reconnecting';

export type RoomSyncTracker = {
  readonly roomId: string;
  attach: (sub: TrackedRoomSubscription) => void;
  markFirstSynced: () => void;
  markFirstSyncFailed: (error?: unknown) => void;
  recordFailure: (error: unknown) => void;
  getSyncRecovery: () => RoomSyncRecovery | null;
  /**
   * Reset to an idle (not-joined, not-reconnectable) state because the live
   * subscription was intentionally torn down (e.g. the sync lease was released
   * and the debounced room-leave fired). The tracker is reusable: a later
   * `attach()` clears this. Without it, `unsubscribe()` leaves the last status
   * (`'joined'`) in place, so the room keeps reporting `'synced'` forever.
   */
  markStopped: () => void;
  getSyncState: () => RoomSyncState;
  subscribeSyncState: (listener: (state: RoomSyncState) => void) => () => void;
  needsReconnect: () => boolean;
  hasReconnectSignal: (localReconnectActive: boolean) => boolean;
  dispose: () => void;
};

// Streams exposes the original code in its sanitized message. RepoTransportError.code
// is a transport-independent classification used for retry decisions.
const streamsErrorCodePattern =
  /^(?:Failed to join (?:meta room|(?:doc|Flock doc) room [^ ]+)|Streams (?:connect|join|sync|upload|download|provision) failed): ([a-z0-9_.:-]{1,128})$/i;

export function createRoomSyncTracker(roomId: string): RoomSyncTracker {
  let status: RepoTransportRoomStatus | null = null;
  let firstSynced = false;
  let initialSyncFailed = false;
  let disposed = false;
  // True after markStopped() until the next attach(): the live subscription was
  // intentionally torn down, so the room is idle (not joined, not reconnectable).
  let stopped = false;
  let activeSubscription: TrackedRoomSubscription | null = null;
  let firstSyncRecovery: Promise<void> | null = null;
  let detachStatusListener: (() => void) | null = null;
  const listeners = new Set<(state: RoomSyncState) => void>();

  const getSyncState = (): RoomSyncState => {
    if (disposed || stopped) {
      return 'idle';
    }
    // A detached binding means the transport is deliberately absent (signed
    // out, route pending) — idle, never a reconnectable problem.
    if (status === 'detached') {
      return 'idle';
    }
    if (status === 'joined') {
      if (firstSynced) {
        return 'synced';
      }
      return initialSyncFailed ? 'error' : 'syncing';
    }
    if (status === 'reconnecting') {
      return 'reconnecting';
    }
    if (status === 'disconnected') {
      return 'disconnected';
    }
    if (status === 'error' || initialSyncFailed) {
      return 'error';
    }
    return 'connecting';
  };

  let recovery: RoomSyncRecovery | null = null;
  const recordFailure = (error: unknown) => {
    if (typeof error !== 'object' || error === null) return;
    const cause =
      'cause' in error && typeof error.cause === 'object' && error.cause !== null
        ? error.cause
        : error;
    const outerMessage =
      'message' in error && typeof error.message === 'string' ? error.message : '';
    const message =
      'message' in cause && typeof cause.message === 'string' ? cause.message : outerMessage;
    const code =
      streamsErrorCodePattern.exec(message)?.[1] ??
      streamsErrorCodePattern.exec(outerMessage)?.[1] ??
      ('code' in cause && typeof cause.code === 'string' ? cause.code : undefined);
    if (!code || code === 'unknown' || !/^[a-z0-9_.:-]{1,128}$/i.test(code)) return;
    const lastError = {
      code,
      message: redactSensitiveTokens(message),
      occurredAt: new Date().toISOString(),
    };
    recovery = { outcome: 'failed', error: lastError };
    console.warn('Session room sync failed', { roomId, ...lastError });
  };

  const emitSyncState = () => {
    const nextState = getSyncState();
    if (nextState === 'synced' && recovery?.outcome === 'failed') {
      recovery = { outcome: 'recovered', error: recovery.error };
      console.info('Session room sync recovered', { roomId, ...recovery.error });
    }
    for (const listener of Array.from(listeners)) {
      listener(nextState);
    }
  };

  const retryFirstSyncAfterReconnect = (sub: TrackedRoomSubscription) => {
    if (firstSynced || firstSyncRecovery) {
      return;
    }

    initialSyncFailed = false;
    const recovery = sub.firstSyncedWithRemote
      .then(() => {
        if (disposed || activeSubscription !== sub) {
          return;
        }
        firstSynced = true;
        initialSyncFailed = false;
        emitSyncState();
      })
      .catch((error: unknown) => {
        if (disposed || activeSubscription !== sub) {
          return;
        }
        initialSyncFailed = true;
        recordFailure(error);
        emitSyncState();
      })
      .finally(() => {
        if (firstSyncRecovery === recovery) {
          firstSyncRecovery = null;
        }
      });
    firstSyncRecovery = recovery;
  };

  const setStatus = (nextStatus: RepoTransportRoomStatus) => {
    status = nextStatus;
    if (nextStatus === 'joined') {
      if (firstSynced) {
        initialSyncFailed = false;
      } else if (initialSyncFailed && activeSubscription) {
        retryFirstSyncAfterReconnect(activeSubscription);
      }
    }
    emitSyncState();
  };

  const tracker: RoomSyncTracker = {
    roomId,
    attach: (sub) => {
      stopped = false;
      detachStatusListener?.();
      activeSubscription = sub;
      detachStatusListener = sub.onStatusChange(setStatus);
    },
    markFirstSynced: () => {
      stopped = false;
      firstSynced = true;
      initialSyncFailed = false;
      if (!status) {
        status = 'joined';
      }
      emitSyncState();
    },
    recordFailure: (error) => {
      recordFailure(error);
      emitSyncState();
    },
    getSyncRecovery: () => recovery,
    markFirstSyncFailed: (error) => {
      initialSyncFailed = true;
      recordFailure(error);
      emitSyncState();
    },
    markStopped: () => {
      if (disposed) {
        return;
      }
      stopped = true;
      status = null;
      initialSyncFailed = false;
      firstSyncRecovery = null;
      detachStatusListener?.();
      detachStatusListener = null;
      activeSubscription = null;
      emitSyncState();
    },
    getSyncState,
    subscribeSyncState: (listener) => {
      listeners.add(listener);
      listener(getSyncState());
      return () => {
        listeners.delete(listener);
      };
    },
    needsReconnect: () =>
      !disposed &&
      !stopped &&
      status !== 'detached' &&
      (isTerminalRoomStatus(status) || (initialSyncFailed && !isReconnectStatus(status))),
    hasReconnectSignal: (localReconnectActive) =>
      !disposed &&
      (status === 'reconnecting' || (tracker.needsReconnect() && localReconnectActive)),
    dispose: () => {
      disposed = true;
      detachStatusListener?.();
      detachStatusListener = null;
      activeSubscription = null;
      emitSyncState();
      listeners.clear();
    },
  };

  return tracker;
}
