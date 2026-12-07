/**
 * Process-wide latch set as soon as graceful shutdown begins.
 *
 * Turn recovery logic must consult it before replaying work: during shutdown
 * the ACP connections are torn down by us, so a "stale connection" prompt
 * error does NOT mean the agent rejected the prompt — the write may already
 * have reached it, and replaying would duplicate it.
 */
let cliProcessShuttingDown = false;

export const markCliProcessShuttingDown = (): void => {
  cliProcessShuttingDown = true;
};

export const isCliProcessShuttingDown = (): boolean => cliProcessShuttingDown;
