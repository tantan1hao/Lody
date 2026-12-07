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

const now = new Date('2026-12-03T08:00:00Z');
const nowSec = now.getTime() / 1000;
const cards: WfCardMeta[] = [
  {
    card: 'task',
    project: 'Lody',
    owner: 'PM',
    title: 'Task',
    status: 'done',
    tone: 'ok',
    updatedAt: nowSec - 60,
  },
  {
    card: 'step',
    project: 'Lody',
    owner: 'PM',
    title: 'Step',
    after: ['task'],
    status: 'done',
    tone: 'ok',
    updatedAt: nowSec - 30,
  },
  {
    card: 'other',
    project: 'Other',
    owner: 'PM',
    title: 'Other task',
    status: 'done',
    tone: 'ok',
    updatedAt: nowSec - 90,
  },
];

const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const authClient = createLodyAuthClient();
const i18n = createInstance();

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

async function render(view: 'desktop' | 'mobile') {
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
      wfBoard: { cards, holds: [] },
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

async function click(target: HTMLElement) {
  await act(async () => target.click());
}

function row(id: string, within: ParentNode = container) {
  return within.querySelector(`[data-card-id="${id}"], [data-wf-card-id="${id}"]`);
}

it('hides the project scrollbar while retaining horizontal overflow', async () => {
  await render('desktop');
  await openJiangongBrainTab(container);
  await click(container.querySelector<HTMLButtonElement>('button[data-jg-project="Lody"]')!);
  const tabs = button('Lody').parentElement!;
  expect(tabs.classList.contains('overflow-x-auto')).toBe(true);
  expect(tabs.classList.contains('[scrollbar-width:none]')).toBe(true);
  expect(tabs.classList.contains('[&::-webkit-scrollbar]:hidden')).toBe(true);
});

it.each(['desktop', 'mobile'] as const)(
  'archives one step and restores it in place on %s',
  async (view) => {
    await render(view);
    await openJiangongBrainTab(container);
    await click(container.querySelector<HTMLButtonElement>('button[data-jg-project="Lody"]')!);
    const step = row('step')!;
    expect(step).not.toBeNull();
    const position = (step as HTMLElement).style.left;
    const order = () =>
      [
        ...container.querySelectorAll(view === 'desktop' ? '[data-wf-card-id]' : '[data-card-id]'),
      ].map((item) => item.getAttribute(view === 'desktop' ? 'data-wf-card-id' : 'data-card-id'));
    const before = order();
    await click(button('归档', view === 'desktop' ? step : step.closest('li')!));
    expect(row('step')).toBeNull();
    expect(row('task')).not.toBeNull();
    await click(button('已归档 1'));
    await click(button('取消归档', row('step')!.closest('li')!));
    expect(button('已归档 0')).toBeDefined();
    expect(row('step')).not.toBeNull();
    expect((row('step') as HTMLElement).style.left).toBe(position);
    expect(order()).toEqual(before);
  }
);
