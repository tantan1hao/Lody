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
    lastOutputAt: running ? nowSec - age : undefined,
  };
}

const cards: WfCardMeta[] = [
  card('Lody', 'old-passed', 25 * 3600),
  { ...card('Lody', 'old-wait', 3 * day), status: 'waiting', tone: 'wait' },
  card('Lody', 'recent-passed', 60),
  card('Lody', 'recent-running', 60, true),
  { ...card('Lody', 'recent-failed', 120), status: 'failed', tone: 'bad' },
  { ...card('Lody', 'old-replaced', 2 * day), from: undefined, status: 'failed', tone: 'bad' },
  { ...card('Other', 'new-stopped', 60), from: 'old-replaced', status: 'stopped', tone: 'off' },
];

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

async function render(view: 'desktop' | 'mobile', extra: Record<string, unknown> = {}, extraCards: WfCardMeta[] = []) {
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
      wfBoard: { cards: [...cards, ...extraCards], holds: [{ project: ' 心里 ' }, { project: 'pdrs' }] },
      ...extra,
    } as MachineMeta & { wfBoard: { cards: WfCardMeta[]; holds: { project: string }[] } };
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

it.each(['mobile', 'desktop'] as const)(
  'archives and restores finished cards on %s',
  async (view) => {
    await render(view);
    await openJiangongBrainTab(container);
    const home = container.querySelector('[data-home]')!;
    const counts = home.textContent;
    expect(counts).toMatch(/要你定 1/);
    expect(counts).toMatch(/在跑 1/);
    expect(counts).toMatch(/没过 \/ 没验全 1/);
    expect(row('old-passed')).toBeNull();
    await click(button('已归档 2'));
    expect(row('old-passed')).not.toBeNull();
    expect(row('old-replaced')).not.toBeNull();
    await click(button('已归档 2'));
    await click(button('归档已结束'));
    expect(row('recent-passed')).toBeNull();
    await click(container.querySelector<HTMLButtonElement>('button[data-jg-project="Lody"]')!);
    expect(row('recent-running')).not.toBeNull();
    expect(row('old-wait')).not.toBeNull();
    await click(button('已归档 4'));
    expect(row('new-stopped')).not.toBeNull();
    const archivedPass = row('old-passed')!.closest('li')!;
    await click(button('取消归档', archivedPass));
    await click(button('已归档 3'));
    expect(row('old-passed')).not.toBeNull();
    expect(row('recent-failed')).not.toBeNull();
    expect(home.textContent).toBe(counts);
  }
);

it('shows cards hidden the old way (wfHidden) in the archived drawer, not on the board', async () => {
  await render('desktop', { 'wfHidden:legacy-hidden': 'yes' }, [card('Lody', 'legacy-hidden', 3600)]);
  expect(row('legacy-hidden')).toBeNull();
  expect(container.querySelector('[data-archive-drawer]')).toBeNull();
  await click(button('已归档 3'));
  const drawer = container.querySelector('[data-archive-drawer]')!;
  expect(drawer).not.toBeNull();
  expect(row('legacy-hidden', drawer)).not.toBeNull();
  expect(row('old-passed', drawer)).not.toBeNull();
  expect(button('取消归档', row('legacy-hidden', drawer)!.closest('li')!)).toBeDefined();
  await click(drawer.querySelector('button[aria-label="关闭已归档"]') as HTMLElement);
  expect(container.querySelector('[data-archive-drawer]')).toBeNull();
});

it('archives only the selected project when a project tab is picked', async () => {
  await render('desktop');
  const tab = [...container.querySelectorAll('button')].find((node) => node.textContent?.trim().startsWith('Other'));
  expect(tab, 'Other tab').toBeDefined();
  await click(tab!);
  await click(button('归档已结束'));
  await click(button('已归档 3'));
  const drawer = container.querySelector('[data-archive-drawer]')!;
  expect(row('new-stopped', drawer)).not.toBeNull();
  // 其他项目刚结束的卡不受影响
  expect(row('recent-passed', drawer)).toBeNull();
});
