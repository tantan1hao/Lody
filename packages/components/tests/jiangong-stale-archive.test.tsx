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
import { createStore, Provider, useAtomValue } from 'jotai';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import zhCN from '../../../locales/zh_CN.json';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { buildHomeGlance, MobileHomeGlance } from '../src/components/mobile/mobile-home-glance';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { JiangongView } from '../src/components/jiangong/project-board';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';

const now = new Date('2026-12-03T08:00:00Z');
const nowSec = now.getTime() / 1000;
const hour = 3600;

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

const staleReview = {
  ...card('Lody', 'stale-review', 48 * hour),
  status: 'review_fail',
  tone: 'bad',
};
const freshReview = {
  ...card('Lody', 'fresh-review', 2 * hour),
  status: 'review_fail',
  tone: 'bad',
};
const staleInput = {
  ...card('Lody', 'stale-input', 48 * hour),
  status: 'needs_input',
  tone: 'wait',
};
const staleRunning = {
  ...card('Lody', 'stale-running', 60, true),
  lastOutputAt: nowSec - 47 * hour,
};
const activeRunning = {
  ...card('Lody', 'active-running', 60, true),
  lastOutputAt: nowSec - 10 * 60,
};

const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const authClient = createLodyAuthClient();
const i18n = createInstance();

function HomeFixture() {
  const machines = useAtomValue(machineMetaCacheAtom);
  const machine = machines.fixture as MachineMeta & { wfBoard: { cards: WfCardMeta[] } };
  const model = buildHomeGlance({
    brainTasks: [],
    cards: machine.wfBoard.cards.map((entry) => ({
      ...entry,
      id: entry.card,
      title: entry.title ?? entry.card,
      tone: entry.tone ?? '',
      updatedAtMs: (entry.updatedAt ?? 0) * 1000,
      lastOutputAtMs: (entry.lastOutputAt ?? 0) * 1000,
    })),
    nowMs: now.getTime(),
  });
  return (
    <div data-home>
      <MobileHomeGlance model={model} onOpen={() => {}} />
    </div>
  );
}

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

async function render(cards: WfCardMeta[]) {
  await i18n.init({
    lng: 'zh_CN',
    keySeparator: false,
    resources: { zh_CN: { translation: zhCN } },
  });
  vi.setSystemTime(now);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const store = createStore();
  const machine: MachineMeta & { wfBoard: { cards: WfCardMeta[]; holds: { project: string }[] } } =
    {
      id: 'fixture-machine' as MachineMeta['id'],
      name: 'Fixture',
      cliVersion: '0.0.1',
      os: 'darwin',
      sessions: [],
      wfBoard: { cards, holds: [{ project: ' 心里 ' }, { project: 'pdrs' }] },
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
              <ForceMobileLayoutProvider force={false}>
                <I18nextProvider i18n={i18n}>
                  <JiangongView />
                  <HomeFixture />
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

async function click(target: HTMLElement) {
  await act(async () => target.click());
}

function row(id: string, within: ParentNode = container) {
  return within.querySelector(`[data-card-id="${id}"], [data-wf-card-id="${id}"]`);
}

it('automatically archives a 48-hour-old failed review and honors restore and single-card archive', async () => {
  await render([staleReview]);
  await openJiangongBrainTab(container);
  expect(row('stale-review')).toBeNull();
  await click(button('已归档 1'));
  const archived = container.querySelector('[data-archive-drawer]')!;
  await click(button('取消归档', row('stale-review', archived)!.closest('li')!));
  expect(button('归档已结束').disabled).toBe(false);
  await click(container.querySelector<HTMLButtonElement>('button[data-jg-project="Lody"]')!);
  await click(button('归档', row('stale-review')!));
  expect(row('stale-review', container.querySelector('[data-archive-drawer]')!)).not.toBeNull();
  expect(container.querySelector('[data-dag-node][data-wf-card-id="stale-review"]')).toBeNull();
});

it('shows a two-hour-old failed review and excludes a shelved card from attention and home counts', async () => {
  await render([freshReview, staleInput, staleReview]);
  await openJiangongBrainTab(container);
  expect(row('stale-input')).toBeNull();
  await click(button('要你处理1'));
  expect(row('fresh-review')).not.toBeNull();
  expect(row('stale-input')).toBeNull();
  expect(container.querySelector('[data-home]')?.textContent).toMatch(/要你定 0/);
  expect(container.querySelector('[data-home]')?.textContent).toMatch(/没过 \/ 没验全 1/);
});

it('removes the task line when its last visible card is archived', async () => {
  await render([
    card('Lody', 'line-root', 48 * hour),
    { ...staleReview, card: 'line-review', of: 'line-root', kind: '验收' },
    freshReview,
  ]);
  await openJiangongBrainTab(container);
  expect(button('已归档 2')).toBeDefined();
  await click(container.querySelector<HTMLButtonElement>('button[data-jg-project="Lody"]')!);
  expect(container.textContent).not.toContain('任务 2');
  expect(container.querySelector('[title="line-root"]')).toBeNull();
  expect(container.querySelector('[title="fresh-review"]')).not.toBeNull();
  expect(row('line-root')).toBeNull();
  expect(row('line-review')).toBeNull();
  expect(row('fresh-review')).not.toBeNull();
});

it('shows a 47-hour-idle running card as shelved and counts only recent output as running', async () => {
  await render([staleRunning, activeRunning]);
  await openJiangongBrainTab(container);
  expect(button('要你处理0')).toBeDefined();
  expect(container.querySelector('[data-jg-overview]')?.textContent).toContain('在跑1');
  await click(container.querySelector<HTMLButtonElement>('button[data-jg-project="Lody"]')!);
  expect(row('stale-running')?.textContent).toContain('已搁置');
  expect(row('stale-running')?.textContent).not.toContain('在跑');
  expect(row('active-running')?.textContent).toContain('在跑');
  expect(container.textContent).toContain('1 在跑');
  expect(container.textContent).not.toContain('2 在跑');
});
