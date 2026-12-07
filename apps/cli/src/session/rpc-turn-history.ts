import {
  buildPendingUserHistoryEntry,
  getLegacyReadForSessionHistoryStatus,
  type SessionHistoryInput,
} from '@lody/shared';
import type { SessionRpcTurnOffer } from './session-dispatch-watcher';

/** Materialize an RPC turn at its original place, even if a newer send has synced. */
export function insertRecoveredUserTurn(
  history: SessionHistoryInput[],
  offer: SessionRpcTurnOffer,
  isSteer = false
): boolean {
  if (history.some((entry) => entry.role === 'user' && entry.id === offer.userTurnId)) {
    return false;
  }
  const { timestamp, userId } = offer;
  const { _lodyHistory, ...inputConfig } = offer.inputConfig;
  if (isSteer) inputConfig._lodyDeliveryKind = 'steer';
  const inputBlocks =
    inputConfig.inputBlocks ??
    (inputConfig.prompt ? [{ type: 'text' as const, text: inputConfig.prompt }] : []);
  const entry = buildPendingUserHistoryEntry({
    userId,
    timestamp,
    inputConfig,
    inputBlocks,
    preserveText: true,
    clientNonce: _lodyHistory?.clientNonce,
    replyToId: _lodyHistory?.replyToId,
  });
  if (!entry) {
    throw new Error('RPC turn does not contain a valid user history entry');
  }
  const sentAt = Date.parse(timestamp);
  const nextUser = history.findIndex(
    (candidate) => candidate.role === 'user' && Date.parse(candidate.timestamp) > sentAt
  );
  // The turn is already executing. `pending_apply` is the pre-delivery steer
  // state the chat lifts out of the transcript; an applied steer is `processing`.
  history.splice(nextUser === -1 ? history.length : nextUser, 0, {
    ...entry,
    id: offer.userTurnId,
    status: 'processing',
    read: getLegacyReadForSessionHistoryStatus('processing'),
    rpcTurnHistory: true,
  });
  return true;
}
