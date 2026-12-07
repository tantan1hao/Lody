import type { SessionHistoryInput, SessionId } from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';

/**
 * RPC starts ACP before the user's history list insertion syncs. Appending the
 * reply by itself would race that insertion and could permanently put the
 * reply first. Wait for the original row, or insert the RPC copy before
 * releasing any output writers. Both copies share a logical id, and
 * the executor merges late-arriving copies into one row in the document.
 */
export type TurnHistoryGateOpenReason =
  | 'user-turn-synced'
  | 'user-turn-recovered'
  | 'user-turn-unavailable'
  | 'disposed';

export type TurnHistoryGateArgs = {
  logger: Logger;
  sessionId: SessionId;
  userTurnId: string;
  readHistory: () => Promise<SessionHistoryInput[]>;
  lastSyncProgressAt?: () => number;
  subscribeHistory: (listener: () => void) => (() => void) | undefined;
  /** Local mutation only. Returns false if the original already arrived. */
  recoverUserTurn?: () => Promise<boolean>;
  /** Create the assistant entry before releasing any output writers. */
  onBeforeOpen?: (reason: TurnHistoryGateOpenReason) => Promise<void>;
  timeoutMs?: number;
  maxWaitMs?: number;
};

/**
 * Recover after 45 seconds without backlog progress on this session.
 * The document reports progress only while its own catch-up download is
 * still advancing. A new message does not move this clock.
 * The wait is also capped at 2 minutes from the moment this turn started
 * waiting, so continued backlog progress cannot postpone recovery forever.
 */
export const DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS = 45_000;
export const DEFAULT_TURN_HISTORY_GATE_MAX_WAIT_MS = 120_000;

export class TurnHistoryGate {
  private phase: 'waiting' | 'opening' | 'open';
  private readonly opened: Promise<void>;
  private releaseWaiters: () => void = () => {};
  private unsubscribe: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checking = false;
  private recheckRequested = false;
  private readonly createdAtMs = Date.now();

  private constructor(private readonly args: TurnHistoryGateArgs | null) {
    this.phase = args ? 'waiting' : 'open';
    if (!args) {
      this.opened = Promise.resolve();
      return;
    }
    this.opened = new Promise<void>((resolve) => {
      this.releaseWaiters = resolve;
    });
    const timeoutMs = args.timeoutMs ?? DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS;
    const maxWaitMs = args.maxWaitMs ?? DEFAULT_TURN_HISTORY_GATE_MAX_WAIT_MS;
    this.scheduleTimeout(Math.min(timeoutMs, maxWaitMs));
    this.unsubscribe = args.subscribeHistory(() => this.scheduleCheck());
    this.scheduleCheck();
  }

  static alreadyOpen(): TurnHistoryGate {
    return new TurnHistoryGate(null);
  }

  static waitForUserTurn(args: TurnHistoryGateArgs): TurnHistoryGate {
    return new TurnHistoryGate(args);
  }

  get isOpen(): boolean {
    return this.phase === 'open';
  }

  waitUntilOpen(): Promise<void> {
    return this.opened;
  }

  /** Release waiters on teardown without writing new history. */
  dispose(): void {
    void this.openGate('disposed');
  }

  private scheduleTimeout(delayMs: number): void {
    this.timer = setTimeout(() => {
      const args = this.args;
      if (!args || this.phase !== 'waiting') return;
      const now = Date.now();
      const timeoutMs = args.timeoutMs ?? DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS;
      const maxWaitMs = args.maxWaitMs ?? DEFAULT_TURN_HISTORY_GATE_MAX_WAIT_MS;
      const capAt = this.createdAtMs + maxWaitMs;
      const lastProgress = Math.max(this.createdAtMs, args.lastSyncProgressAt?.() ?? 0);
      const dueAt = Math.min(lastProgress + timeoutMs, capAt);
      if (now >= dueAt) void this.openGate('timeout');
      else this.scheduleTimeout(dueAt - now);
    }, delayMs);
    this.timer.unref?.();
  }

  private scheduleCheck(): void {
    const args = this.args;
    if (this.phase !== 'waiting' || !args) {
      return;
    }
    if (this.checking) {
      this.recheckRequested = true;
      return;
    }
    this.checking = true;
    void (async () => {
      try {
        do {
          this.recheckRequested = false;
          if (this.phase !== 'waiting') {
            return;
          }
          const history = await args.readHistory();
          if (history.some((entry) => entry.role === 'user' && entry.id === args.userTurnId)) {
            await this.openGate('user-turn-synced');
            return;
          }
        } while (this.recheckRequested);
      } catch (error) {
        args.logger.debug(
          `[${args.sessionId}] Turn history gate check failed: ${formatErrorMessage(error)}`
        );
      } finally {
        this.checking = false;
      }
    })();
  }

  private async openGate(trigger: 'user-turn-synced' | 'timeout' | 'disposed'): Promise<void> {
    const args = this.args;
    if (this.phase !== 'waiting' || !args) {
      return;
    }
    this.phase = 'opening';
    clearTimeout(this.timer);
    this.unsubscribe?.();
    this.unsubscribe = undefined;

    let reason: TurnHistoryGateOpenReason;
    try {
      if (trigger === 'timeout') {
        if (!args.recoverUserTurn) {
          throw new Error('Missing RPC history payload');
        }
        reason = (await args.recoverUserTurn()) ? 'user-turn-recovered' : 'user-turn-synced';
      } else {
        reason = trigger;
      }
    } catch (error) {
      args.logger.error(
        `[${args.sessionId}] User turn ${args.userTurnId} history recovery failed: ${formatErrorMessage(error)}`
      );
      // Keep the generated reply even if the original cannot be reconstructed.
      reason = 'user-turn-unavailable';
    }

    if (reason === 'user-turn-recovered') {
      args.logger.warn(
        `[${args.sessionId}] Recovered user turn ${args.userTurnId} after ${Date.now() - this.createdAtMs}ms waiting for history sync`
      );
    }

    if (reason !== 'disposed') {
      try {
        await args.onBeforeOpen?.(reason);
      } catch (error) {
        // The user row is already ordered. Downstream flush can create the reply.
        args.logger.error(
          `[${args.sessionId}] Turn history gate onBeforeOpen failed: ${formatErrorMessage(error)}`
        );
      }
    }
    this.phase = 'open';
    args.logger.debug(
      `[${args.sessionId}] User turn ${args.userTurnId} history gate opened (${reason}) after ${Date.now() - this.createdAtMs}ms`
    );
    this.releaseWaiters();
  }
}
