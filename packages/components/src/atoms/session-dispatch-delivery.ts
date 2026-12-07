import { atom } from 'jotai';
import { atomWithStorage } from 'jotai/utils';

export type SessionSendFailure = 'offline' | 'rejected' | 'timeout';

export const failedSessionSendsAtom = atomWithStorage<Record<string, SessionSendFailure>>(
  'lody-session-send-failures',
  {},
  undefined,
  { getOnInit: true }
);

export const retryingSessionSendsAtom = atom<ReadonlySet<string>>(new Set<string>());

/**
 * User turns the executor ACKed over the `session/dispatch-turn` RPC fast
 * path, keyed `${sessionId}:${userTurnId}`.
 *
 * The ACK means exactly "the executor stashed the turn" — it is NOT a delivery
 * claim. The sender renders it as an honest intermediate state while the
 * entry's durable CRDT status is still `pending`; the delivered checkmark
 * comes from the status the machine syncs back after the prompt was written
 * to the agent. A steer the agent applied is the one exception: its applied
 * ACK confirms delivery directly.
 */
export const rpcAcceptedTurnsAtom = atom<ReadonlySet<string>>(new Set<string>());

export const getRpcAcceptedTurnKey = (sessionId: string, userTurnId: string): string =>
  `${sessionId}:${userTurnId}`;

const RPC_DELIVERED_TURN_LIMIT = 200;

/** Add an accepted turn, trimming the oldest keys so the set stays bounded. */
export const addRpcAcceptedTurn = (
  previous: ReadonlySet<string>,
  key: string
): ReadonlySet<string> => {
  const next = new Set(previous);
  next.add(key);
  while (next.size > RPC_DELIVERED_TURN_LIMIT) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
};
