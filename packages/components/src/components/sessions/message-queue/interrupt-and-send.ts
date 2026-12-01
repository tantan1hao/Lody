/**
 * Cancel the in-flight assistant turn, then dispatch the queued message.
 * With no in-flight turn, dispatch is the whole operation.
 * A failed cancel does not dispatch.
 */
export async function interruptThenSendQueuedMessage(input: {
  activeAssistantTurnId: string | null;
  cancelTurn: (turnId: string) => Promise<void>;
  dispatch: () => Promise<boolean>;
}): Promise<'cancelled_and_dispatched' | 'dispatched' | 'cancel_failed' | 'dispatch_failed'> {
  if (input.activeAssistantTurnId) {
    try {
      await input.cancelTurn(input.activeAssistantTurnId);
    } catch {
      return 'cancel_failed';
    }
  }
  const accepted = await input.dispatch();
  if (!accepted) return 'dispatch_failed';
  return input.activeAssistantTurnId ? 'cancelled_and_dispatched' : 'dispatched';
}

/**
 * The queue head can be sent immediately whether or not an assistant turn is in flight.
 * The turn id is intentionally not an input.
 */
export function queueHeadSendNowVisible(input: {
  isSessionActive: boolean;
  isExternalHistoryRefreshing: boolean;
}): boolean {
  return input.isSessionActive && !input.isExternalHistoryRefreshing;
}
