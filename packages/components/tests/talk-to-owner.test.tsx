// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import zhCN from '../../../locales/zh_CN.json';
import { expect, it } from 'vitest';
import { JiangongBoardSummary } from '../src/components/jiangong/board-summary';
import { findWfOwnerSession, resolveWfOwnerCard } from '../src/components/jiangong/talk-to-owner';
import type { CardItem } from '../src/components/jiangong/jiangong-view';

function card(
  id: string,
  updatedAt: number,
  status: string,
  kind = '实施',
  previewHtml?: string
): CardItem {
  const wf = { card: id, updatedAt, status, kind, previewHtml };
  const session: CardItem['main']['session'] = {
    id: `session-${id}` as CardItem['main']['session']['id'],
    machineId: 'fixture-machine' as CardItem['main']['session']['machineId'],
    createdAt: '2026-12-05T01:00:00Z',
    userId: 'fixture-user',
    agentType: 'codex',
    cliType: 'builtin',
    wf,
  };
  return {
    card: id,
    owner: 'fixture',
    main: { session, wf },
    updatedAt,
    running: status === 'running',
    tone: 'run',
    familyTone: 'run',
    unread: false,
    sessionIds: [session.id],
    waitsFor: [],
    children: [],
    others: [],
  };
}

it('prefers running work, then the latest implementation, then review', () => {
  const running = card('agentcpm-1205-ssdopt', 1, 'running');
  const passed = card('agentcpm-1205-done', 3, 'done');
  const review = card('agentcpm-1205-done-rv', 4, 'pass', '验收');
  expect(findWfOwnerSession([passed, review, running])).toBe(running.main.session.id);
  expect(findWfOwnerSession([review, passed])).toBe(passed.main.session.id);
  expect(findWfOwnerSession([review])).toBe(review.main.session.id);
  const queued = { ...running, noSession: true, sessionIds: ['wf-card-queued'] };
  expect(findWfOwnerSession([queued, passed])).toBe(passed.main.session.id);
  expect(findWfOwnerSession([queued])).toBeUndefined();
  expect(findWfOwnerSession([passed, running], new Set([running.main.session.id]))).toBe(
    passed.main.session.id
  );
});

it('binds an exact card title or a synced session id without matching a review suffix', () => {
  const id = 'agentcpm-1205-ssdopt';
  const workflow = { card: id, status: 'running' };
  const other = { ...card(id + '-rv', 2, 'pass').main.session, wf: undefined, title: id + '-rv' };
  const session = { ...card(id, 1, 'running').main.session, wf: undefined, title: `[wf] ${id}` };
  expect(resolveWfOwnerCard(session, [workflow])).toBe(workflow);
  expect(resolveWfOwnerCard(other, [workflow])).toBeUndefined();
  const synced = { ...workflow, session: session.id };
  expect(resolveWfOwnerCard({ ...session, title: 'Renamed' }, [synced])).toBe(synced);
});

it('opens the running project owner and the owner of the linked delivery independently', async () => {
  const running = card('agentcpm-1205-ssdopt', 1, 'running');
  const delivered = card('agentcpm-1205-done', 2, 'done', '实施', 'https://example.test/report');
  const container = document.createElement('div');
  const root = createRoot(container);
  const opened: string[] = [];
  const i18n = createInstance();
  await i18n.init({
    lng: 'zh_CN',
    keySeparator: false,
    resources: { zh_CN: { translation: zhCN } },
  });
  try {
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <JiangongBoardSummary
            groups={[{ project: 'agentCPM', flat: [delivered, running], latest: 2 }]}
            attention={new Set()}
            counts={null}
            now={new Date(3000)}
            onProject={() => {
              throw new Error('opened project instead of owner');
            }}
            onAttention={() => {}}
            onSession={(id) => opened.push(id)}
          />
        </I18nextProvider>
      );
    });
    expect(container.querySelector('a')?.href).toBe('https://example.test/report');
    const buttons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === i18n.t('jiangong.findOwner')
    );
    expect(buttons).toHaveLength(2);
    buttons[0].click();
    buttons[1].click();
    expect(opened).toEqual([running.main.session.id, delivered.main.session.id]);
  } finally {
    await act(async () => root.unmount());
  }
});
