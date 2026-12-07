// @vitest-environment jsdom

import { openJiangongBrainTab } from './jiangong-test-navigation';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { MachineMeta, WfCardMeta } from '@lody/shared';
import { createStore, Provider } from 'jotai';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import zhCN from '../../../locales/zh_CN.json';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { JiangongView } from '../src/components/jiangong/project-board';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';

const now = new Date('2026-12-04T09:06:00Z');
const nowSec = now.getTime() / 1000;
const day = 86400;

function card(project: string, id: string, age: number, running = false): WfCardMeta {
  return {
    card: id,
    project,
    owner: `${project} PM`,
    title: id,
    status: running ? 'running' : 'done',
    tone: running ? 'run' : 'ok',
    updatedAt: nowSec - age,
  };
}

const cards: WfCardMeta[] = [
  card('Recent history', 'archive-only', 25 * 3600),
  card('PDRS', 'retired-project-card', 30, true),
  card('Lody', 'running', 3 * day, true),
  { ...card('Lody', 'unresolved', 3 * day), status: 'waiting', tone: 'wait' },
  { ...card('Lody', 'resolved-failure', 120), status: 'failed', tone: 'bad' },
  { ...card('Lody', 'replacement', 60), of: 'resolved-failure' },
  ...['hold-1', 'hold-2', 'hold-3'].map((id) => ({
    ...card('心里', id, 3 * day),
    status: 'waiting',
    tone: 'wait',
  })),
];

const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const authClient = createLodyAuthClient();
const i18n = createInstance();

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

async function render(view: 'desktop' | 'mobile', fresh = false) {
  await i18n.init({
    lng: 'zh_CN',
    keySeparator: false,
    resources: { zh_CN: { translation: zhCN } },
  });
  vi.setSystemTime(now);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const store = createStore();
  const machine: MachineMeta & { wfBoard: { cards: WfCardMeta[]; holds: { project: string }[] }; brainTasks: unknown } =
    {
      id: 'fixture-machine' as MachineMeta['id'],
      name: 'Fixture',
      cliVersion: '0.0.1',
      os: 'darwin',
      sessions: [],
      wfBoard: { cards, holds: [{ project: ' 心里 ' }, { project: 'pdrs' }, { project: '投顾' }] },
      brainTasks: {
        updatedAt: fresh ? '2026-12-04T08:56:00Z' : '2026-11-30T09:05:00Z',
        at: now.getTime(),
        tasks: [
          { id: 'decision', title: '主脑待定事项', status: '等长官' },
          { id: 'old-done', title: '主脑旧完成事项', status: '已完成', updatedAt: '2026-12-02T08:00:00Z' },
        ],
      },
    };
  store.set(machineMetaCacheAtom, { fixture: machine });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <Provider store={store}>
        <PlatformContext.Provider value={platform}>
          <LocalPlatformAuthProvider authClient={authClient}>
            <RouterContextProvider router={router}>
              <ForceMobileLayoutProvider force={view === 'mobile'}>
                <I18nextProvider i18n={i18n}>
                  <JiangongView />
                </I18nextProvider>
              </ForceMobileLayoutProvider>
            </RouterContextProvider>
          </LocalPlatformAuthProvider>
        </PlatformContext.Provider>
      </Provider>
    );
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function button(label: string, within: ParentNode = container) {
  const found = [...within.querySelectorAll('button')].find(
    (node) => node.textContent?.trim() === label
  );
  expect(found, label).toBeDefined();
  return found!;
}

function attentionOverview(count: number) {
  const overview = container.querySelector('[data-jg-overview]');
  expect(overview).not.toBeNull();
  const control = Array.from(overview!.querySelectorAll('button')).find(
    (item) => item.querySelector('span')?.textContent === '要你处理'
  );
  expect(control?.querySelector('strong')?.textContent).toBe(String(count));
  return control!;
}

async function click(target: HTMLElement) {
  await act(async () => target.click());
}

function row(id: string, within: ParentNode = container) {
  return within.querySelector(`[data-card-id="${id}"], [data-wf-card-id="${id}"]`);
}

function project(name: string) {
  const node = container.querySelector(`[data-jg-project="${name}"]`)!;
  expect(node, name).not.toBeNull();
  return node;
}

function comesBefore(first: Node, second: Node) {
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

for (const view of ['desktop', 'mobile'] as const) {
  it(`puts a four-day-old ledger below every project and reveals it on request (${view})`, async () => {
    await render(view);
    await openJiangongBrainTab(container);
    const toggle = button('主脑台账 4 天没更新');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    comesBefore(project('心里'), toggle);
    expect(container.textContent).not.toContain('主脑待定事项');
    await click(toggle);
    expect(container.textContent).toContain('主脑待定事项');
  });

  it(`shows the fresh ledger first and moves old completed brain cards into the archive (${view})`, async () => {
    await render(view, true);
    await openJiangongBrainTab(container);
    const lane = container.querySelector('[data-brain-lane]')!;
    expect(lane.textContent).toContain('主脑待定事项');
    comesBefore(lane, project('Lody'));
    expect(container.textContent).not.toContain('主脑旧完成事项');
    await click(button('已归档 2'));
    expect(container.querySelector('[aria-label="已归档"]')?.textContent).toContain('主脑旧完成事项');
  });

  it(`puts active projects before collapsed paused and archive-only projects (${view})`, async () => {
    await render(view);
    await openJiangongBrainTab(container);
    const active = project('Lody');
    for (const name of ['Recent history', '心里', '投顾']) {
      const folded = project(name);
      comesBefore(active, folded);
      expect(folded.getAttribute('aria-expanded')).toBe('false');
    }
    expect(container.querySelector('[data-jg-project="PDRS"]')).toBeNull();
    expect(row('hold-1')).toBeNull();
  });

  it(`counts only unresolved attention when the ledger is stale (${view})`, async () => {
    await render(view);
    await openJiangongBrainTab(container);
    attentionOverview(1);
    await click(button('主脑台账 4 天没更新'));
    attentionOverview(1);
  });

  it(`filters to fresh brain decisions only after archiving, leaving old wf cards in project rows (${view})`, async () => {
    await render(view, true);
    await openJiangongBrainTab(container);
    await click(button('归档已结束'));
    await click(attentionOverview(1));
    expect(container.textContent).toContain('主脑待定事项');
    expect(container.textContent).not.toContain('主脑旧完成事项');
    // 旧流程卡不再算进「要你处理」，筛选视图里不出现；项目行里照旧能看到。
    expect(row('unresolved')).toBeNull();
    expect(row('resolved-failure')).toBeNull();
    expect(row('replacement')).toBeNull();
    await click(button('1 要你看'));
    expect(container.querySelector('[data-brain-lane]')).not.toBeNull();
    await click(project('Lody'));
    expect(row('unresolved')).not.toBeNull();
  });
}
