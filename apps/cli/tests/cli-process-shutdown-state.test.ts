import { describe, expect, it } from 'vitest';
import {
  isAcpSessionNotFoundError,
  shouldRecoverStaleACPConnectionPrompt,
} from '../src/session/acp-error-classification';
import {
  isCliProcessShuttingDown,
  markCliProcessShuttingDown,
} from '../src/lib/cli-process-shutdown-state';

// Matches the transport-disposal text isAgentDisconnectedError looks for.
const agentDisconnectedError = new Error('ACP connection closed');

describe('stale ACP prompt recovery vs process shutdown', () => {
  it('recovers a stale connection prompt while the process is running', () => {
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error: agentDisconnectedError,
        alreadyAttempted: false,
        hasPromptOutput: false,
      })
    ).toBe(true);
  });

  it('never replays a prompt while the process is shutting down', () => {
    expect(isCliProcessShuttingDown()).toBe(false);
    markCliProcessShuttingDown();
    expect(isCliProcessShuttingDown()).toBe(true);
    expect(
      shouldRecoverStaleACPConnectionPrompt({
        error: agentDisconnectedError,
        alreadyAttempted: false,
        hasPromptOutput: false,
        processShuttingDown: true,
      })
    ).toBe(false);
    expect(isAcpSessionNotFoundError(new Error('nope'))).toBe(false);
  });
});
