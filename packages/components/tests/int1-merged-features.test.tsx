// @vitest-environment jsdom

import { SessionIdSchema, type SessionHistoryParsed, type WfCardMeta } from '@lody/shared';
import i18next from 'i18next';
import { createStore, Provider } from 'jotai';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  failedSessionSendsAtom,
  getRpcDeliveredTurnKey,
  retryingSessionSendsAtom,
} from '../src/atoms/session-dispatch-delivery';
import { MessageSendStatusProvider } from '../src/components/ai-gui/message-send-status-context';
import { MessageRowView } from '../src/components/ai-gui/view';
import { JiangongBoardSummary } from '../src/components/jiangong/board-summary';
import type { CardItem } from '../src/components/jiangong/jiangong-view';
import { initI18n } from '../src/i18n';

const now = new Date(2026, 11, 5, 12);
const nowSeconds = now.getTime() / 1000;

function makeCard(wf: WfCardMeta & { updatedAt: number }): CardItem {
  const id = SessionIdSchema.parse(`session-${wf.card}`);
  const tone = wf.tone ?? 'off';
  return {
    card: wf.card,
    owner: 'fixture-owner',
    main: {
      wf,
      session: {
        id,
        machineId: 'fixture-machine' as CardItem['main']['session']['machineId'],
        createdAt: now.toISOString(),
        userId: 'fixture-user',
        agentType: 'codex',
        cliType: 'builtin',
        wf,
      },
    },
    running: wf.status === 'running',
    updatedAt: wf.updatedAt,
    tone,
    familyTone: tone,
    unread: false,
    sessionIds: [id],
    waitsFor: [],
    children: [],
    others: [],
  };
}

it('keeps summary counts and owner navigation available while retrying the original conversation turn', async () => {
  await initI18n('en');
  const running = makeCard({
    card: 'fixture-running',
    status: 'running',
    updatedAt: nowSeconds - 60,
  });
  const delivered = makeCard({
    card: 'fixture-delivered',
    status: 'done',
    updatedAt: nowSeconds - 10,
    previewHtml: 'https://example.test/delivery',
  });
  const returned = makeCard({
    card: 'fixture-returned',
    status: 'review_fail',
    kind: '验收',
    updatedAt: nowSeconds - 5,
  });
  const failedTurn = {
    id: 'original-turn',
    role: 'user',
    userId: 'fixture-user',
    items: [{ type: 'text', text: 'Please check the current task' }],
    status: 'pending',
    timestamp: now.toISOString(),
    read: false,
  } satisfies SessionHistoryParsed;
  const store = createStore();
  const storageKey = 'lody-session-send-failures';
  const previousFailures = localStorage.getItem(storageKey);
  const retryRequests: { sessionId: string; turnId: string }[] = [];
  const openedProjects: string[] = [];
  const groups = [
    {
      project: 'Fixture project',
      flat: [delivered, returned, running],
      latest: returned.updatedAt,
    },
  ];
  const attention = new Set([returned.card]);

  function Workspace({ message }: { message: SessionHistoryParsed }) {
    const [sessionId, setSessionId] = useState<string>();
    return (
      <>
        <JiangongBoardSummary
          groups={groups}
          attention={attention}
          additionalAttention={0}
          now={now}
          onProject={(project) => openedProjects.push(project)}
          onAttention={() => {}}
          onSession={setSessionId}
        />
        {sessionId === running.main.session.id ? (
          <section aria-label="Owner conversation">
            <MessageSendStatusProvider
              sendingIds={new Set()}
              retry={async (turnId) => {
                retryRequests.push({ sessionId, turnId });
              }}
            >
              <MessageRowView sessionId={running.main.session.id} message={message} />
            </MessageSendStatusProvider>
          </section>
        ) : null}
      </>
    );
  }

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = (message: SessionHistoryParsed) =>
    act(async () =>
      root.render(
        <Provider store={store}>
          <Workspace message={message} />
        </Provider>
      )
    );
  const counts = () =>
    [...container.querySelectorAll('[data-jg-overview] strong')].map((item) => item.textContent);
  const button = (scope: ParentNode, label: string) =>
    [...scope.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
  const turn = () => container.querySelector('[data-session-turn-id="original-turn"]');
  const sendKey = getRpcDeliveredTurnKey(running.main.session.id, failedTurn.id);

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    store.set(failedSessionSendsAtom, { [sendKey]: 'offline' });
    await render(failedTurn);
    expect(counts()).toEqual(['1', '1', '1', '1']);
    expect(turn()).toBeNull();
    const row = container.querySelector('[data-jg-project="Fixture project"]')?.closest('li');
    expect(row?.querySelector('a')?.getAttribute('href')).toBe('https://example.test/delivery');
    if (!row) throw new Error('Project summary row is missing');
    const findOwner = i18next.t('jiangong.findOwner', '找负责人');
    const ownerButton = button(row, findOwner);
    expect(ownerButton?.disabled).toBe(false);
    await act(async () => ownerButton?.click());
    expect(openedProjects).toEqual([]);

    const failedBubble = turn();
    expect(failedBubble?.textContent).toContain('Please check the current task');
    const conversation = container.querySelector('[aria-label="Owner conversation"]');
    if (!conversation) throw new Error('The running owner conversation did not open');
    expect(conversation.querySelector('[role="status"]')?.textContent).toContain('Not sent');
    expect(conversation.querySelector('[role="status"]')?.textContent).toContain(
      'Connection unavailable.'
    );
    const retryButton = button(conversation, 'Retry');
    expect(retryButton?.disabled).toBe(false);
    await act(async () => retryButton?.click());
    expect(retryRequests).toEqual([{ sessionId: running.main.session.id, turnId: failedTurn.id }]);

    await act(async () => store.set(retryingSessionSendsAtom, new Set([sendKey])));
    const inFlight = button(conversation, 'Retrying…');
    expect(inFlight?.disabled).toBe(true);
    await act(async () => inFlight?.click());
    expect(retryRequests).toHaveLength(1);

    await render({ ...failedTurn, status: 'seen', read: true });
    expect(turn()).toBe(failedBubble);
    expect(turn()?.textContent).toContain('Please check the current task');
    expect(conversation.querySelector('[role="status"]')).toBeNull();
    expect(button(conversation, 'Retry')).toBeUndefined();
    expect(counts()).toEqual(['1', '1', '1', '1']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (previousFailures === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previousFailures);
    vi.unstubAllGlobals();
  }
});
