import type { SessionHistoryInput, SessionId } from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';

/**
 * RPC starts ACP before the user's history list insertion syncs. Appending the
 * reply by itself would race that insertion and could permanently put the
 * reply first. Wait for the original row, or insert the RPC copy before
 * releasing any output writers. Both copies share a logical id: history
 * readers prefer the recovered position when the original arrives late.
 */
export type TurnHistoryGateOpenReason = 'user-turn-synced' | 'user-turn-recovered' | 'disposed';

export type TurnHistoryGateArgs = {
  logger: Logger;
  sessionId: SessionId;
  userTurnId: string;
  readHistory: () => Promise<SessionHistoryInput[]>;
  subscribeHistory: (listener: () => void) => (() => void) | undefined;
  /** Local mutation only. Returns false if the original already arrived. */
  recoverUserTurn?: () => Promise<boolean>;
  /** Create the assistant entry before releasing any output writers. */
  onBeforeOpen?: (reason: TurnHistoryGateOpenReason) => Promise<void>;
  timeoutMs?: number;
};

/** Allow a roughly 40s cold sync before recovering from the RPC payload. */
export const DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS = 45_000;

export class TurnHistoryGate {
  private phase: 'waiting' | 'opening' | 'open' | 'failed';
  private readonly opened: Promise<void>;
  private releaseWaiters: () => void = () => {};
  private rejectWaiters: (error: unknown) => void = () => {};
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
    this.opened = new Promise<void>((resolve, reject) => {
      this.releaseWaiters = resolve;
      this.rejectWaiters = reject;
    });
    // The gate can fail before the first output writer attaches its waiter.
    void this.opened.catch(() => undefined);
    this.timer = setTimeout(() => {
      void this.openGate('timeout');
    }, args.timeoutMs ?? DEFAULT_TURN_HISTORY_GATE_TIMEOUT_MS);
    this.timer.unref?.();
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
      this.phase = 'failed';
      args.logger.error(
        `[${args.sessionId}] User turn ${args.userTurnId} history recovery failed: ${formatErrorMessage(error)}`
      );
      this.rejectWaiters(error);
      return;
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
