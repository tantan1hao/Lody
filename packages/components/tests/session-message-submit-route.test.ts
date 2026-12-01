import { describe, expect, it } from 'vitest';
import {
  guideQueueAnnouncement,
  guideQueueHeadAction,
  resolveSessionMessageSubmitRoute,
} from '../src/components/sessions/session-message-submit-route';

const resolve = (overrides: Partial<Parameters<typeof resolveSessionMessageSubmitRoute>[0]> = {}) =>
  resolveSessionMessageSubmitRoute({
    forceDirect: false,
    forceQueue: false,
    isPromptBusy: false,
    hasUnfinishedAssistantTurn: false,
    queuedMessageBehavior: 'queue',
    ...overrides,
  });

describe('resolveSessionMessageSubmitRoute', () => {
  it('direct-dispatches only when both live and transcript activity are idle', () => {
    expect(resolve()).toEqual({ type: 'direct_dispatch' });
  });

  it('queues across the history-before-presence ordering window', () => {
    expect(resolve({ hasUnfinishedAssistantTurn: true })).toEqual({
      type: 'queue',
      reason: 'unfinished_assistant_turn',
    });
  });

  it('does not steer without positive live prompt activity', () => {
    expect(
      resolve({
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
      })
    ).toEqual({ type: 'queue', reason: 'unfinished_assistant_turn' });
  });

  it('steers only a live prompt with a known unfinished assistant turn', () => {
    expect(
      resolve({
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
      })
    ).toEqual({ type: 'guide' });
  });

  it('queues guide when the agent does not advertise acknowledged steer', () => {
    expect(
      resolve({
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
        canSteer: false,
      })
    ).toEqual({ type: 'queue', reason: 'steer_unsupported' });
  });

  it('honors explicit route overrides with forceDirect taking precedence', () => {
    expect(resolve({ forceQueue: true })).toEqual({ type: 'queue', reason: 'forced' });
    expect(
      resolve({
        forceDirect: true,
        forceQueue: true,
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
      })
    ).toEqual({ type: 'direct_dispatch' });
  });

  it('queues a room send when transport is down or a user send is in flight', () => {
    expect(resolve({ isRoom: true, transportDown: true })).toEqual({
      type: 'queue',
      reason: 'transport_down',
    });
    expect(resolve({ isRoom: true, roomUserSendInFlight: true })).toEqual({
      type: 'queue',
      reason: 'room_send_in_flight',
    });
    expect(
      resolve({
        isRoom: true,
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });
    expect(
      resolve({
        isRoom: true,
        isPromptBusy: true,
        queuedMessageBehavior: 'guide',
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });
  });

  it('waits for the assistant turn instead of silently queueing a busy guide send', () => {
    const route = resolve({
      isPromptBusy: true,
      queuedMessageBehavior: 'guide',
    });
    expect(route).toEqual({ type: 'await_assistant_turn' });
    expect(guideQueueAnnouncement(route, 'guide')).toBe(
      '当前回复还没开始，这条先排队。回复一出现就按引导发出。'
    );
    expect(guideQueueAnnouncement(route, 'queue')).toBeNull();
    expect(
      resolve({
        isPromptBusy: true,
        queuedMessageBehavior: 'guide',
        canSteer: false,
      })
    ).toEqual({ type: 'queue', reason: 'steer_unsupported' });
  });

  it('explains a guide-mode queue when the message cannot steer yet', () => {
    const unfinished = resolve({
      hasUnfinishedAssistantTurn: true,
      queuedMessageBehavior: 'guide',
    });
    expect(unfinished).toEqual({ type: 'queue', reason: 'unfinished_assistant_turn' });
    expect(guideQueueAnnouncement(unfinished, 'guide')).toBe('这条没能直接引导，已排队。');
    expect(guideQueueAnnouncement(unfinished, 'queue')).toBeNull();

    const noSteer = resolve({
      isPromptBusy: true,
      hasUnfinishedAssistantTurn: true,
      queuedMessageBehavior: 'guide',
      canSteer: false,
    });
    expect(guideQueueAnnouncement(noSteer, 'guide')).toBe('该会话不支持引导，已排队');
  });
});

describe('guideQueueHeadAction', () => {
  const base = {
    behavior: 'guide' as const,
    switchedToGuide: false,
    assistantTurnAppeared: false,
    hasQueueHead: true,
    isPromptBusy: false,
    hasAssistantTurn: false,
  };

  it('processes the queue head when the user switches to guide and the session can send', () => {
    expect(guideQueueHeadAction({ ...base, switchedToGuide: true })).toBe('process');
    expect(
      guideQueueHeadAction({
        ...base,
        switchedToGuide: true,
        isPromptBusy: true,
        hasAssistantTurn: true,
      })
    ).toBe('process');
  });

  it('waits when guide is selected while the prompt is busy and no assistant turn is visible', () => {
    expect(
      guideQueueHeadAction({
        ...base,
        switchedToGuide: true,
        isPromptBusy: true,
        hasAssistantTurn: false,
      })
    ).toBe('wait');
  });

  it('processes the head once the waited-for assistant turn appears', () => {
    expect(
      guideQueueHeadAction({
        ...base,
        assistantTurnAppeared: true,
        isPromptBusy: true,
        hasAssistantTurn: true,
      })
    ).toBe('process');
  });

  it('does not process the head on an ordinary guide-mode render', () => {
    expect(guideQueueHeadAction(base)).toBe('none');
    expect(guideQueueHeadAction({ ...base, behavior: 'queue', switchedToGuide: true })).toBe(
      'none'
    );
    expect(guideQueueHeadAction({ ...base, switchedToGuide: true, hasQueueHead: false })).toBe(
      'none'
    );
  });
});
