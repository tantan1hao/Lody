/**
 * Collapses a burst of persist requests into one batch per debounce window.
 *
 * Requests for the same key share a batch result. A request arriving while a
 * batch is in flight goes into the next one, with its own result.
 */
export type PersistCoalescerOptions<Reason> = {
  readonly debounceMs: number;
  /** Runs one batch and optionally reports failures specific to individual requests. */
  readonly flush: (reasons: readonly Reason[]) => Promise<void | ReadonlyMap<Reason, unknown>>;
  readonly onError?: (error: unknown, reasons: readonly Reason[]) => void;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
};

const createBarrier = () => {
  let complete: (() => void) | undefined;
  let fail: ((error: unknown) => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    complete = resolve;
    fail = reject;
  });
  return {
    promise,
    resolve: () => complete?.(),
    reject: (error: unknown) => fail?.(error),
  };
};

export class PersistCoalescer<Reason> {
  private pending = new Map<Reason, ReturnType<typeof createBarrier> | null>();
  private timer: unknown = null;
  private running: Promise<void> | null = null;

  constructor(private readonly options: PersistCoalescerOptions<Reason>) {}

  /** Request a flush. Returns immediately; the flush runs on the debounce edge. */
  request(reason: Reason): void {
    if (!this.pending.has(reason)) {
      this.pending.set(reason, null);
    }
    this.pump();
  }

  /** Resolve only after the batch covering this request was persisted. */
  requestAndWait(reason: Reason): Promise<void> {
    const barrier = this.pending.get(reason) ?? createBarrier();
    this.pending.set(reason, barrier);
    this.pump();
    return barrier.promise;
  }

  /** True while a flush is in flight or one is scheduled. */
  get busy(): boolean {
    return this.running !== null || this.timer !== null || this.pending.size > 0;
  }

  /**
   * Run any scheduled flush now instead of waiting out the debounce window.
   * Used on teardown, so a pending window cannot swallow the last persist.
   */
  async flushNow(): Promise<void> {
    while (this.running || this.pending.size > 0) {
      this.cancelTimer();
      await (this.running ?? this.drain());
    }
  }

  /** Drop any scheduled flush without running it. */
  cancel(): void {
    this.cancelTimer();
    for (const barrier of this.pending.values()) {
      barrier?.reject(new Error('Scheduled persist was cancelled'));
    }
    this.pending.clear();
  }

  private cancelTimer(): void {
    if (this.timer === null) {
      return;
    }
    const clear = this.options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as never));
    clear(this.timer);
    this.timer = null;
  }

  private pump(): void {
    if (this.timer !== null || this.running || this.pending.size === 0) {
      return;
    }
    const set = this.options.setTimer ?? setTimeout;
    this.timer = set(() => {
      this.timer = null;
      void this.drain();
    }, this.options.debounceMs);
  }

  private async drain(): Promise<void> {
    if (this.running || this.pending.size === 0) {
      return;
    }
    const pending = this.pending;
    this.pending = new Map();
    const reasons = [...pending.keys()];
    if (reasons.every((reason) => typeof reason === 'string')) {
      reasons.sort();
    }
    const completion = createBarrier();
    this.running = completion.promise;
    try {
      const failures = await this.options.flush(reasons);
      for (const [reason, barrier] of pending) {
        if (failures?.has(reason)) {
          const error = failures.get(reason);
          barrier?.reject(error);
          this.options.onError?.(error, [reason]);
        } else {
          barrier?.resolve();
        }
      }
    } catch (error) {
      for (const barrier of pending.values()) {
        barrier?.reject(error);
      }
      this.options.onError?.(error, reasons);
    } finally {
      this.running = null;
      completion.resolve();
      // A steady stream gets a fresh window between flushes.
      this.pump();
    }
  }
}
