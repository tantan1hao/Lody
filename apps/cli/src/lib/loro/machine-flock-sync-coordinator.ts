import { getMachineFlockDocId, type MachineId, type WorkspaceId } from '@lody/shared';
import type { LoroRepo, RepoTransportRoomStatus, TransportSubscription } from 'loro-repo';

import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';

import { computeLoroReconnectDelayMs } from './connection-recovery';
import {
  isRecoverableStreamsRoomStatus,
  streamsRoomBinding,
  type StreamsRoomBinding,
} from './streams-room-binding';
import {
  FROZEN_APPEND_SELF_HEAL_LOG_TAG,
  isFrozenLocalAppendSyncError,
  rebuildFlockDocStreamsSession,
  reportHasFrozenLocalAppendFailure,
} from './streams-session-self-heal';
import { readTimeoutEnv, withTimeout } from './timeout-utils';

type MachineFlockSyncState = {
  machineId: MachineId;
  docId: string;
  dirty: boolean;
  dirtyVersion: number;
  retryAttempt: number;
  retryTimer: NodeJS.Timeout | null;
  activeSync: Promise<boolean> | null;
  joinPromise: Promise<void> | null;
  roomSub: TransportSubscription | null;
  // Detached-aware 'streams' binding view of `roomSub`; all status reads and
  // first-sync waits go through it, never the classic surface (which hides
  // 'detached' behind 'disconnected' and would rejoin-spin while offline).
  roomBinding: StreamsRoomBinding | null;
  detachRoomStatusListener: (() => void) | null;
  // Frozen-append self-heal bookkeeping (see streams-session-self-heal.ts).
  healAwaitingVerification: boolean;
  consecutiveHealFailures: number;
  healInFlight: Promise<void> | null;
  // Same-doc rebuilds wait until this time. markDirty syncs immediately, so
  // the retry timer alone does not stop a tight rebuild loop.
  nextRebuildAtMs: number;
};

/** Process-lifetime self-heal counters, for log-based statistics. */
export type FrozenAppendSelfHealStats = {
  detected: number;
  rebuilds: number;
  rebuildErrors: number;
  succeeded: number;
  failed: number;
  escalations: number;
};

export type FrozenAppendSelfHealEscalation = {
  machineId: MachineId;
  docId: string;
  consecutiveFailures: number;
  stats: FrozenAppendSelfHealStats;
};

/** Consecutive failed self-heals of one doc before falling back to a process restart. */
export const FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES = 3;
/**
 * A process younger than this never escalates: a wedge that survives a fresh
 * process is not something another restart fixes, and restarting again would
 * only feed the supervisor's crash-loop breaker.
 */
const FROZEN_APPEND_ESCALATION_MIN_UPTIME_MS = 10 * 60_000;

export type MachineFlockSyncCoordinatorOptions = {
  repo: LoroRepo;
  workspaceId: WorkspaceId;
  logger: Logger;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  random?: () => number;
  /** Destroys and rebuilds the doc's Streams room session. Injected by tests. */
  rebuildRoomSession?: (docId: string) => Promise<void>;
  /** Process-restart fallback after repeated failed self-heals. */
  onSelfHealExhausted?: (escalation: FrozenAppendSelfHealEscalation) => void;
  /** Process uptime in ms. Injected by tests. */
  uptimeMs?: () => number;
};

export type MachineFlockSyncRequestOptions = {
  reason?: string;
  timeoutMs?: number;
  scheduleRetry?: boolean;
  resetBackoff?: boolean;
};

// The dirty flag plus the meta-room-synced retry pick the doc up on re-attach,
// which is why 'detached' must stay non-recoverable here too.
const isRecoverableMachineFlockRoomStatus = isRecoverableStreamsRoomStatus;

export class MachineFlockSyncCoordinator {
  private readonly repo: LoroRepo;
  private readonly workspaceId: WorkspaceId;
  private readonly logger: Logger;
  private readonly random: () => number;
  private readonly retryBaseDelayMs?: number;
  private readonly retryMaxDelayMs?: number;
  private readonly states = new Map<MachineId, MachineFlockSyncState>();
  private cleanedUp = false;
  private readonly rebuildRoomSession: (docId: string) => Promise<void>;
  private onSelfHealExhausted: ((escalation: FrozenAppendSelfHealEscalation) => void) | null;
  private readonly uptimeMs: () => number;
  private escalated = false;
  private readonly healStats: FrozenAppendSelfHealStats = {
    detected: 0,
    rebuilds: 0,
    rebuildErrors: 0,
    succeeded: 0,
    failed: 0,
    escalations: 0,
  };

  constructor(options: MachineFlockSyncCoordinatorOptions) {
    this.repo = options.repo;
    this.workspaceId = options.workspaceId;
    this.logger = options.logger;
    this.random = options.random ?? Math.random;
    this.retryBaseDelayMs = options.retryBaseDelayMs;
    this.retryMaxDelayMs = options.retryMaxDelayMs;
    this.rebuildRoomSession =
      options.rebuildRoomSession ?? ((docId) => rebuildFlockDocStreamsSession(this.repo, docId));
    this.onSelfHealExhausted = options.onSelfHealExhausted ?? null;
    this.uptimeMs = options.uptimeMs ?? (() => process.uptime() * 1_000);
  }

  setSelfHealExhaustedHandler(
    handler: ((escalation: FrozenAppendSelfHealEscalation) => void) | null
  ): void {
    this.onSelfHealExhausted = handler;
  }

  getSelfHealStats(): FrozenAppendSelfHealStats {
    return { ...this.healStats };
  }

  /**
   * Out-of-band frozen-append detection (see frozen-append-diag-bridge.ts).
   * The raw wedge sentence never reaches the syncOnce() error path here —
   * LoroRepo sanitizes it to internal_error first — so doc.ts forwards the
   * matching diagnostic payload here. The docId must belong to this
   * workspace; anything else is foreign noise and is ignored.
   */
  async notifyFrozenAppendDetected(docId: string, detail: string): Promise<void> {
    if (this.cleanedUp) return;
    const prefix = this.workspaceId + ':mf:';
    if (!docId.startsWith(prefix)) return;
    const machineId = docId.slice(prefix.length) as MachineId;
    if (machineId.length === 0) return;
    const state = this.getState(machineId);
    state.dirty = true;
    // The diagnostic fires from inside the failing room write/sync, so the
    // coordinator's own one-shot sync or join may still be settling. Await it
    // first: restartRoomSessions refuses a room with active operations, and
    // rebuilding while our own sync holds the room is a deterministic loss.
    if (state.activeSync) {
      try {
        await state.activeSync;
      } catch {
        // The failure is the reason we are here.
      }
    }
    if (state.joinPromise) {
      try {
        await state.joinPromise;
      } catch {
        // Same.
      }
    }
    if (this.cleanedUp) return;
    await this.handleFrozenAppendFailure(state, 'diag-frozen-append', detail);
  }

  ensureJoined(machineId: MachineId, options: { reason?: string } = {}): Promise<void> {
    const state = this.getState(machineId);
    return this.ensureStateJoined(state, options.reason ?? 'ensure-joined');
  }

  markDirty(machineId: MachineId, options: MachineFlockSyncRequestOptions = {}): void {
    if (this.cleanedUp) {
      return;
    }

    const state = this.getState(machineId);
    state.dirty = true;
    state.dirtyVersion += 1;
    if (options.resetBackoff) {
      state.retryAttempt = 0;
    }

    const reason = options.reason ?? 'dirty';
    void this.ensureStateJoined(state, `dirty:${reason}`).catch((error: unknown) => {
      this.logger.debug(
        `[${this.workspaceId}] Machine Flock room join failed before background sync (machine=${machineId} reason=${reason}): ${formatErrorMessage(
          error
        )}`
      );
    });
    void this.syncNow(machineId, {
      ...options,
      reason,
      scheduleRetry: options.scheduleRetry ?? true,
    });
  }

  async syncNow(
    machineId: MachineId,
    options: MachineFlockSyncRequestOptions = {}
  ): Promise<boolean> {
    if (this.cleanedUp) {
      return false;
    }

    const state = this.getState(machineId);
    if (state.activeSync) {
      return await state.activeSync;
    }

    state.activeSync = this.syncStateNow(state, options).finally(() => {
      state.activeSync = null;
    });
    return await state.activeSync;
  }

  retryDirtyNow(reason: string): void {
    if (this.cleanedUp) {
      return;
    }

    for (const state of this.states.values()) {
      if (!state.dirty) {
        continue;
      }
      this.clearRetryTimer(state);
      state.retryAttempt = 0;
      void this.syncNow(state.machineId, {
        reason,
        scheduleRetry: true,
        resetBackoff: true,
      });
    }
  }

  async cleanUp(): Promise<void> {
    this.cleanedUp = true;
    const pendingOperations: Promise<unknown>[] = [];
    for (const state of this.states.values()) {
      this.clearRetryTimer(state);
      if (state.activeSync) {
        pendingOperations.push(state.activeSync);
      }
      if (state.joinPromise) {
        pendingOperations.push(state.joinPromise);
      }
      if (state.healInFlight) {
        pendingOperations.push(state.healInFlight);
      }
      this.releaseRoomSubscription(state);
    }
    await Promise.allSettled(pendingOperations);
    this.states.clear();
  }

  private async syncStateNow(
    state: MachineFlockSyncState,
    options: MachineFlockSyncRequestOptions
  ): Promise<boolean> {
    const reason = options.reason ?? 'sync-now';
    if (options.resetBackoff) {
      state.retryAttempt = 0;
    }
    this.clearRetryTimer(state);

    try {
      await this.ensureStateJoined(state, `sync:${reason}`);
    } catch (error) {
      this.logger.debug(
        `[${this.workspaceId}] Machine Flock room join failed before sync (machine=${state.machineId} reason=${reason}): ${formatErrorMessage(
          error
        )}`
      );
    }

    const syncVersion = state.dirtyVersion;
    const timeoutMs =
      options.timeoutMs ?? readTimeoutEnv('LODY_LORO_SYNC_MACHINE_FLOCK_TIMEOUT_MS', 8_000);
    const timeoutMessage = `Timeout waiting for machine Flock doc sync (doc=${state.docId})`;

    try {
      const handle = await this.repo.openFlockDoc(state.docId);
      const report = await withTimeout(handle.syncOnce(), timeoutMs, timeoutMessage);
      // A resolved syncOnce is only a durable cloud confirmation when at least
      // one transport actually attempted and succeeded. With ZERO transports
      // (offline, nothing attached) it resolves vacuously — the doc must stay
      // dirty so the meta-room-synced retry pushes it after re-attach.
      const confirmed = report.transports.length > 0 && report.ok;
      if (!confirmed) {
        this.logger.debug(
          `[${this.workspaceId}] Machine Flock doc sync resolved without transport confirmation (machine=${state.machineId} reason=${reason} transports=${report.transports.length})`
        );
        // Two different non-confirmations, and only one of them is worth
        // retrying on a timer. ZERO attempted transports means the daemon is
        // deliberately offline: a backoff retry would re-attempt every dirty
        // doc forever (capped at 60s) for nothing, which is the same spin the
        // room-status guard above refuses and the reason the code-collab
        // publisher stays ungated. Stay dirty and let `retryDirtyNow` on
        // meta-room-synced push it the moment a transport attaches.
        const attempted = report.transports.length > 0;
        state.dirty = true;
        if (attempted && reportHasFrozenLocalAppendFailure(report)) {
          await this.handleFrozenAppendFailure(state, reason, 'report');
          return false;
        }
        if (attempted && (options.scheduleRetry ?? true)) {
          this.scheduleRetry(state, reason, false);
        }
        return false;
      }
      this.noteHealVerified(state, reason);
      if (state.dirtyVersion === syncVersion) {
        state.dirty = false;
        state.retryAttempt = 0;
      } else if (state.dirty) {
        this.scheduleRetry(state, `${reason}:new-writes`, true);
      }
      this.logger.debug(
        `[${this.workspaceId}] Machine Flock doc synced (machine=${state.machineId} reason=${reason})`
      );
      return true;
    } catch (error) {
      this.logger.debug(
        `[${this.workspaceId}] Machine Flock doc sync was not confirmed before continuing (machine=${state.machineId} reason=${reason}): ${formatErrorMessage(
          error
        )}`
      );
      if (isFrozenLocalAppendSyncError(error)) {
        state.dirty = true;
        await this.handleFrozenAppendFailure(state, reason, formatErrorMessage(error));
        return false;
      }
      if (options.scheduleRetry ?? true) {
        state.dirty = true;
        this.scheduleRetry(state, reason, false);
      }
      return false;
    }
  }

  /**
   * One detected frozen-append wedge. If a previous heal is awaiting its
   * verification sync, this failure IS that verification failing. Then rebuild
   * the doc's room session (unless the failure budget is spent) and retry.
   */
  private async handleFrozenAppendFailure(
    state: MachineFlockSyncState,
    reason: string,
    detail: string
  ): Promise<void> {
    this.healStats.detected += 1;
    const now = Date.now();
    if (now < state.nextRebuildAtMs) {
      this.scheduleRetry(state, `selfheal-backoff:${reason}`, false, state.nextRebuildAtMs - now);
      return;
    }
    if (state.healAwaitingVerification) {
      state.healAwaitingVerification = false;
      this.recordHealFailure(state, 'still-wedged-after-rebuild');
    }
    if (state.consecutiveHealFailures >= FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES) {
      this.maybeEscalate(state);
      this.scheduleRetry(state, `selfheal-exhausted:${reason}`, false);
      return;
    }
    this.logger.warn(
      `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=detected doc=${state.docId} machine=${state.machineId} reason=${reason} consecutiveFailures=${state.consecutiveHealFailures} ${this.formatHealStats()} error=${JSON.stringify(detail)}`
    );
    await this.rebuildSession(state, reason);
  }

  private async rebuildSession(state: MachineFlockSyncState, reason: string): Promise<void> {
    if (state.healInFlight) {
      await state.healInFlight;
      return;
    }
    state.healInFlight = (async () => {
      this.healStats.rebuilds += 1;
      // Drop our own lease first so the session's refCount can reach zero.
      this.releaseRoomSubscription(state);
      try {
        await this.rebuildRoomSession(state.docId);
        state.healAwaitingVerification = true;
        this.logger.info(
          `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=rebuilt doc=${state.docId} machine=${state.machineId} reason=${reason} ${this.formatHealStats()}`
        );
      } catch (error) {
        this.healStats.rebuildErrors += 1;
        this.recordHealFailure(state, `rebuild-error:${formatErrorMessage(error)}`);
      }
    })();
    try {
      await state.healInFlight;
    } finally {
      state.healInFlight = null;
    }
    if (this.cleanedUp) {
      return;
    }
    if (state.consecutiveHealFailures >= FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES) {
      this.maybeEscalate(state);
    }
    this.armHealBackoff(state, `selfheal:${reason}`);
  }

  private retryDelayMs(attempt: number): number {
    return computeLoroReconnectDelayMs(attempt, {
      baseDelayMs:
        this.retryBaseDelayMs ??
        readTimeoutEnv('LODY_LORO_MACHINE_FLOCK_RETRY_BASE_DELAY_MS', 1_000),
      maxDelayMs:
        this.retryMaxDelayMs ??
        readTimeoutEnv('LODY_LORO_MACHINE_FLOCK_RETRY_MAX_DELAY_MS', 60_000),
      random: this.random,
    });
  }

  /** Spaces the next rebuild of this doc. Does not zero the retry exponent. */
  private armHealBackoff(state: MachineFlockSyncState, reason: string): void {
    const delayMs = this.retryDelayMs(state.retryAttempt);
    state.retryAttempt += 1;
    state.nextRebuildAtMs = Date.now() + delayMs;
    this.scheduleRetry(state, reason, false, delayMs);
  }

  private noteHealVerified(state: MachineFlockSyncState, reason: string): void {
    if (!state.healAwaitingVerification && state.consecutiveHealFailures === 0) {
      return;
    }
    const wasVerifying = state.healAwaitingVerification;
    state.healAwaitingVerification = false;
    state.consecutiveHealFailures = 0;
    state.nextRebuildAtMs = 0;
    if (wasVerifying) {
      this.healStats.succeeded += 1;
    }
    this.logger.info(
      `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=succeeded doc=${state.docId} machine=${state.machineId} reason=${reason} ${this.formatHealStats()}`
    );
  }

  private recordHealFailure(state: MachineFlockSyncState, cause: string): void {
    state.consecutiveHealFailures += 1;
    this.healStats.failed += 1;
    this.logger.warn(
      `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=failed doc=${state.docId} machine=${state.machineId} cause=${JSON.stringify(cause)} consecutiveFailures=${state.consecutiveHealFailures}/${FROZEN_APPEND_SELF_HEAL_MAX_CONSECUTIVE_FAILURES} ${this.formatHealStats()}`
    );
  }

  private maybeEscalate(state: MachineFlockSyncState): void {
    if (this.escalated) {
      return;
    }
    const uptimeMs = this.uptimeMs();
    if (!this.onSelfHealExhausted) {
      this.escalated = true;
      this.logger.warn(
        `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=exhausted-no-restart doc=${state.docId} machine=${state.machineId} cause=no-supervised-restart ${this.formatHealStats()}`
      );
      return;
    }
    if (uptimeMs < FROZEN_APPEND_ESCALATION_MIN_UPTIME_MS) {
      this.escalated = true;
      this.logger.warn(
        `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=exhausted-no-restart doc=${state.docId} machine=${state.machineId} cause=uptime-below-${FROZEN_APPEND_ESCALATION_MIN_UPTIME_MS}ms uptimeMs=${Math.round(uptimeMs)} ${this.formatHealStats()}`
      );
      return;
    }
    this.escalated = true;
    this.healStats.escalations += 1;
    this.logger.warn(
      `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=escalate-process-restart doc=${state.docId} machine=${state.machineId} consecutiveFailures=${state.consecutiveHealFailures} ${this.formatHealStats()}`
    );
    try {
      this.onSelfHealExhausted({
        machineId: state.machineId,
        docId: state.docId,
        consecutiveFailures: state.consecutiveHealFailures,
        stats: { ...this.healStats },
      });
    } catch (error) {
      this.logger.warn(
        `${FROZEN_APPEND_SELF_HEAL_LOG_TAG} event=escalate-error doc=${state.docId} error=${JSON.stringify(formatErrorMessage(error))}`
      );
    }
  }

  private formatHealStats(): string {
    const s = this.healStats;
    return `stats=detected:${s.detected},rebuilds:${s.rebuilds},rebuildErrors:${s.rebuildErrors},succeeded:${s.succeeded},failed:${s.failed},escalations:${s.escalations}`;
  }

  private async ensureStateJoined(state: MachineFlockSyncState, reason: string): Promise<void> {
    if (this.cleanedUp) {
      return;
    }
    if (state.roomSub) {
      if (!isRecoverableMachineFlockRoomStatus(state.roomBinding?.status ?? null)) {
        return;
      }
      this.releaseRoomSubscription(state, state.roomSub);
    }
    if (state.joinPromise) {
      return await state.joinPromise;
    }

    state.joinPromise = (async () => {
      const handle = await this.repo.openFlockDoc(state.docId);
      const sub = await handle.joinRoom();
      if (this.cleanedUp) {
        sub.unsubscribe();
        return;
      }
      const binding = streamsRoomBinding(sub);
      state.roomSub = sub;
      state.roomBinding = binding;
      state.detachRoomStatusListener = binding.onStatusChange((status) => {
        this.handleRoomStatusChange(state, sub, status);
      });
      this.handleRoomStatusChange(state, sub, binding.status);
      if (state.roomSub !== sub) {
        return;
      }
      void binding.firstSyncedWithRemote.then(
        () => {
          if (this.cleanedUp || state.roomSub !== sub) {
            return;
          }
          this.logger.debug(
            `[${this.workspaceId}] Machine Flock room first sync completed (machine=${state.machineId} reason=${reason})`
          );
        },
        (error: unknown) => {
          if (this.cleanedUp || state.roomSub !== sub) {
            return;
          }
          this.logger.debug(
            `[${this.workspaceId}] Machine Flock room first sync failed (machine=${state.machineId} reason=${reason}): ${formatErrorMessage(
              error
            )}`
          );
        }
      );
    })();

    try {
      await state.joinPromise;
    } finally {
      state.joinPromise = null;
    }
  }

  private handleRoomStatusChange(
    state: MachineFlockSyncState,
    sub: TransportSubscription,
    // Runtime statuses come from a RepoRoomSubscription and include 'detached'
    // even though the classic listener type does not name it.
    status: RepoTransportRoomStatus
  ): void {
    if (this.cleanedUp || state.roomSub !== sub) {
      return;
    }
    if (!isRecoverableMachineFlockRoomStatus(status)) {
      return;
    }

    this.logger.debug(
      `[${this.workspaceId}] Machine Flock room became ${status}; will rejoin before the next sync (machine=${state.machineId})`
    );
    this.releaseRoomSubscription(state, sub);
    if (state.dirty) {
      this.scheduleRetry(state, `room-${status}`, false);
    }
  }

  private releaseRoomSubscription(
    state: MachineFlockSyncState,
    sub: TransportSubscription | null = state.roomSub
  ): void {
    if (!sub || state.roomSub !== sub) {
      return;
    }

    state.detachRoomStatusListener?.();
    state.detachRoomStatusListener = null;
    state.roomSub = null;
    state.roomBinding = null;
    sub.unsubscribe();
  }

  private scheduleRetry(
    state: MachineFlockSyncState,
    reason: string,
    resetBackoff: boolean,
    delayOverrideMs?: number
  ): void {
    if (this.cleanedUp || !state.dirty) {
      return;
    }
    if (resetBackoff) {
      state.retryAttempt = 0;
    }
    if (state.retryTimer) {
      return;
    }

    const delayMs = delayOverrideMs ?? this.retryDelayMs(state.retryAttempt);
    if (delayOverrideMs === undefined) {
      state.retryAttempt += 1;
    }
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (this.cleanedUp || !state.dirty) {
        return;
      }
      void this.syncNow(state.machineId, {
        reason: `retry:${reason}`,
        scheduleRetry: true,
      });
    }, delayMs);
    this.logger.debug(
      `[${this.workspaceId}] Scheduled Machine Flock doc sync retry in ${delayMs}ms (machine=${state.machineId} reason=${reason})`
    );
  }

  private clearRetryTimer(state: MachineFlockSyncState): void {
    if (!state.retryTimer) {
      return;
    }
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }

  private getState(machineId: MachineId): MachineFlockSyncState {
    const existing = this.states.get(machineId);
    if (existing) {
      return existing;
    }

    const state: MachineFlockSyncState = {
      machineId,
      docId: getMachineFlockDocId(this.workspaceId, machineId),
      dirty: false,
      dirtyVersion: 0,
      retryAttempt: 0,
      retryTimer: null,
      activeSync: null,
      joinPromise: null,
      roomSub: null,
      roomBinding: null,
      detachRoomStatusListener: null,
      healAwaitingVerification: false,
      consecutiveHealFailures: 0,
      healInFlight: null,
      nextRebuildAtMs: 0,
    };
    this.states.set(machineId, state);
    return state;
  }
}
