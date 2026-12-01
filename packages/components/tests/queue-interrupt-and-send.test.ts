import { describe, expect, it, vi } from 'vitest';
import {
  interruptThenSendQueuedMessage,
  queueHeadSendNowVisible,
} from '../src/components/sessions/message-queue/interrupt-and-send';

describe('interruptThenSendQueuedMessage', () => {
  it('cancels the in-flight turn and only then dispatches the queued message', async () => {
    const order: string[] = [];
    let releaseCancel: () => void = () => undefined;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const cancelTurn = vi.fn(async (turnId: string) => {
      order.push(`cancel:${turnId}`);
      await cancelGate;
    });
    const dispatch = vi.fn(async () => {
      order.push('dispatch');
      return true;
    });

    const pending = interruptThenSendQueuedMessage({
      activeAssistantTurnId: 'assistant-1',
      cancelTurn,
      dispatch,
    });
    await Promise.resolve();
    expect(order).toEqual(['cancel:assistant-1']);
    expect(dispatch).not.toHaveBeenCalled();

    releaseCancel();
    await expect(pending).resolves.toBe('cancelled_and_dispatched');
    expect(order).toEqual(['cancel:assistant-1', 'dispatch']);
  });

  it('dispatches the queue head when no assistant turn is in flight', async () => {
    const cancelTurn = vi.fn(async () => undefined);
    const dispatch = vi.fn(async () => true);
    await expect(
      interruptThenSendQueuedMessage({
        activeAssistantTurnId: null,
        cancelTurn,
        dispatch,
      })
    ).resolves.toBe('dispatched');
    expect(cancelTurn).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch when cancel fails', async () => {
    const dispatch = vi.fn(async () => true);
    await expect(
      interruptThenSendQueuedMessage({
        activeAssistantTurnId: 'assistant-1',
        cancelTurn: async () => {
          throw new Error('cancel failed');
        },
        dispatch,
      })
    ).resolves.toBe('cancel_failed');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('reports a failed dispatch after a successful cancel', async () => {
    await expect(
      interruptThenSendQueuedMessage({
        activeAssistantTurnId: 'assistant-1',
        cancelTurn: async () => undefined,
        dispatch: async () => false,
      })
    ).resolves.toBe('dispatch_failed');
  });
});

describe('queueHeadSendNowVisible', () => {
  it('stays available when no assistant turn is in flight', () => {
    expect(
      queueHeadSendNowVisible({
        isSessionActive: true,
        isExternalHistoryRefreshing: false,
      })
    ).toBe(true);
  });

  it('hides while the session is inactive or history is refreshing', () => {
    expect(
      queueHeadSendNowVisible({
        isSessionActive: false,
        isExternalHistoryRefreshing: false,
      })
    ).toBe(false);
    expect(
      queueHeadSendNowVisible({
        isSessionActive: true,
        isExternalHistoryRefreshing: true,
      })
    ).toBe(false);
  });
});
