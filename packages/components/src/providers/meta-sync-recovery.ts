export class MetaSyncProcessingTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Workspace metadata join made no processing progress for ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Owns the time outside finite HTTP reads: room attachment, decoding, applying,
 * persisting and finishing the join. Each HTTP read has its own throughput timer.
 */
export function createMetaSyncAttempt(timeoutMs: number, onTimeout: (error: Error) => void) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reads = 0;
  let receivedBytes = 0;
  let finished = false;
  const arm = () => {
    clearTimeout(timer);
    if (finished || reads > 0 || controller.signal.aborted) return;
    timer = setTimeout(() => {
      const error = new MetaSyncProcessingTimeoutError(timeoutMs);
      controller.abort(error);
      onTimeout(error);
    }, timeoutMs);
  };
  const finish = () => {
    finished = true;
    clearTimeout(timer);
  };
  arm();

  return {
    get receivedBytes() {
      return receivedBytes;
    },
    startRead() {
      reads++;
      clearTimeout(timer);
      return () => {
        reads--;
        arm();
      };
    },
    receive(bytes: number) {
      receivedBytes += bytes;
    },
    async wait<T>(task: Promise<T>): Promise<T> {
      const { signal } = controller;
      if (signal.aborted) {
        void task.catch(() => {});
        throw signal.reason;
      }
      let onAbort: (() => void) | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        return await Promise.race([task, timeout]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    },
    finish,
    cancel() {
      finish();
      controller.abort();
    },
  };
}

export function createMetaCursorRecovery() {
  let failuresWithoutProgress = 0;
  return {
    reset() {
      failuresWithoutProgress = 0;
    },
    shouldResetCursor(error: unknown, receivedBytes: number): boolean {
      // The replay cursor cannot fix local persistence, decoding or cancellation.
      if (
        error instanceof MetaSyncProcessingTimeoutError ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        failuresWithoutProgress = 0;
        return false;
      }

      // loro-repo exposes the Streams code in this sanitized error message.
      const message = error instanceof Error ? error.message : '';
      if (
        /^Failed to join meta room: (protocol_error|invalid_offset|apply_incomplete)$/.test(message)
      ) {
        failuresWithoutProgress = 0;
        return true;
      }

      if (receivedBytes > 0) {
        failuresWithoutProgress = 0;
        return false;
      }
      failuresWithoutProgress++;
      if (failuresWithoutProgress < 3) return false;
      failuresWithoutProgress = 0;
      return true;
    },
  };
}
