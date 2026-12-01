import type { MachineId } from '@lody/shared';
import { queueText, queueTranslations } from '@/i18n/message-queue';

export type SessionMessageSubmitRoute =
  | { type: 'direct_dispatch' }
  | { type: 'guide' }
  /**
   * Guide mode, the prompt is busy, and the assistant turn id is not visible yet.
   * The caller queues the message and says why, then sends the queue head once the turn appears.
   */
  | { type: 'await_assistant_turn' }
  | {
      type: 'queue';
      reason:
        | 'forced'
        | 'prompt_busy'
        | 'steer_unsupported'
        | 'unfinished_assistant_turn'
        | 'transport_down'
        | 'room_send_in_flight';
    };

export type SessionMessageSubmitRouteInput = {
  forceDirect: boolean;
  forceQueue: boolean;
  isPromptBusy: boolean;
  hasUnfinishedAssistantTurn: boolean;
  queuedMessageBehavior: 'queue' | 'guide';
  /** False when an authoritative capability entry rules out steering. */
  canSteer?: boolean;
  isRoom?: boolean;
  transportDown?: boolean;
  roomUserSendInFlight?: boolean;
};

export function resolveGuideTargetTurnId(input: {
  activeAssistantTurnId: string | undefined;
  history: readonly { id: string; role: string }[];
  ownerMachineId: MachineId | null | undefined;
  runningMachineId: MachineId | undefined;
  processingUserMsgId: string | undefined;
}): string | undefined {
  if (input.activeAssistantTurnId) return input.activeAssistantTurnId;
  if (
    !input.ownerMachineId ||
    input.runningMachineId !== input.ownerMachineId ||
    !input.processingUserMsgId
  ) {
    return undefined;
  }
  // The daemon uses this ID even while the history gate defers the assistant entry.
  const turnId = `assistant:${input.processingUserMsgId}`;
  return input.history.some((entry) => entry.id === turnId && entry.role === 'assistant')
    ? undefined
    : turnId;
}

/**
 * Resolve one authoritative send route from live and durable conversation state.
 *
 * Presence is authoritative for whether a prompt is working right now. The
 * unfinished assistant turn is a conservative ordering barrier for the short
 * cross-room window where history has arrived but presence has not: queuing is
 * safe for both a genuinely active turn and a stale transcript, while direct
 * dispatch can violate the session's single-turn contract.
 *
 * Guide mode never drops a message into the queue without a distinct route the
 * caller can explain. A busy prompt with no visible assistant turn waits for
 * that turn (`await_assistant_turn`) instead of looking like an ordinary queue.
 */
export function resolveSessionMessageSubmitRoute({
  forceDirect,
  forceQueue,
  isPromptBusy,
  hasUnfinishedAssistantTurn,
  queuedMessageBehavior,
  canSteer = true,
  isRoom = false,
  transportDown = false,
  roomUserSendInFlight = false,
}: SessionMessageSubmitRouteInput): SessionMessageSubmitRoute {
  if (forceDirect) {
    return { type: 'direct_dispatch' };
  }
  if (isRoom && transportDown) {
    return { type: 'queue', reason: 'transport_down' };
  }
  if (isRoom && roomUserSendInFlight) {
    return { type: 'queue', reason: 'room_send_in_flight' };
  }
  if (!forceQueue && !isRoom && isPromptBusy && queuedMessageBehavior === 'guide') {
    if (!canSteer) {
      return { type: 'queue', reason: 'steer_unsupported' };
    }
    if (!hasUnfinishedAssistantTurn) {
      return { type: 'await_assistant_turn' };
    }
    return { type: 'guide' };
  }
  if (forceQueue) {
    return { type: 'queue', reason: 'forced' };
  }
  if (isPromptBusy) {
    return { type: 'queue', reason: 'prompt_busy' };
  }
  if (hasUnfinishedAssistantTurn) {
    return { type: 'queue', reason: 'unfinished_assistant_turn' };
  }
  return { type: 'direct_dispatch' };
}

/** User-visible reason when guide mode cannot send immediately. Queue mode stays quiet. */
export function guideQueueAnnouncement(
  route: SessionMessageSubmitRoute,
  queuedMessageBehavior: 'queue' | 'guide'
): string | null {
  if (queuedMessageBehavior !== 'guide') return null;
  if (route.type === 'queue' && route.reason === 'steer_unsupported') {
    return queueTranslations.zh_CN[queueText.steerUnsupportedQueued];
  }
  if (route.type === 'await_assistant_turn') {
    return '当前回复还没开始，这条先排队。回复一出现就按引导发出。';
  }
  if (
    route.type === 'queue' &&
    (route.reason === 'prompt_busy' || route.reason === 'unfinished_assistant_turn')
  ) {
    return '这条没能直接引导，已排队。';
  }
  return null;
}

/**
 * When to act on the queue head after the user enters guide mode, or after the
 * assistant turn they were waiting on shows up. Other renders do nothing, so a
 * queued head is not sent again on every update.
 */
export function guideQueueHeadAction(input: {
  behavior: 'queue' | 'guide';
  switchedToGuide: boolean;
  assistantTurnAppeared: boolean;
  hasQueueHead: boolean;
  isPromptBusy: boolean;
  hasAssistantTurn: boolean;
}): 'process' | 'wait' | 'none' {
  if (input.behavior !== 'guide' || !input.hasQueueHead) return 'none';
  if (!input.switchedToGuide && !input.assistantTurnAppeared) return 'none';
  if (input.isPromptBusy && !input.hasAssistantTurn) return 'wait';
  return 'process';
}
