// @vitest-environment jsdom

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
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { JiangongSidebarPanel, JiangongView } from '../src/components/jiangong/project-board';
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

const cards = [
  card('心里', 'held-recent', 1, true),
  card('心里', 'held-running', 2, true),
  card('心里', 'held-third', 3, true),
  card('多Agent', 'multi-running', 20, true),
  card('agentCPM', 'cpm-running', 40, true),
  card('dot-radar', 'radar-done', 5),
  card('wf', 'wf-running-a', 60, true),
  card('wf', 'wf-running-b', 80, true),
  card('Held', 'held-history', 20 * day),
  card('Old', 'old-history', 7 * day + 1),
  card('Boundary', 'boundary-history', 7 * day),
];
const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const authClient = createLodyAuthClient();

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

async function render(view: 'sidebar' | 'desktop' | 'mobile', currentSessionId?: string) {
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
      wfBoard: { cards, holds: [{ project: ' 心里 ' }, { project: 'held' }] },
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
                {view === 'sidebar' ? (
                  <JiangongSidebarPanel currentSessionId={currentSessionId} />
                ) : (
                  <JiangongView />
                )}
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('opens the sidebar on all projects with the busiest project first', async () => {
  await render('sidebar');
  const firstTab = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === '全部'
  );
  expect(firstTab?.parentElement?.children[1]?.firstElementChild?.textContent).toBe('wf');
  const rows = [...container.querySelectorAll('[data-jg-project]')];
  expect(rows[0]?.getAttribute('data-jg-project')).toBe('wf');
  expect(rows[1]?.getAttribute('data-jg-project')).toBe('多Agent');
});

it.each(['sidebar', 'desktop', 'mobile'] as const)(
  'orders project filters and rows in the %s view',
  async (view) => {
    await render(view);
    const projectFilter = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === '全部'
    );
    expect(projectFilter?.getAttribute('aria-pressed')).toBe('true');
    expect(
      [...projectFilter!.parentElement!.querySelectorAll('button > span:first-child')].map(
        (name) => name.textContent
      )
    ).toEqual([
      'wf',
      '多Agent',
      'agentCPM',
      'dot-radar',
      'Boundary',
      'Old',
      '投顾',
      '心里',
      'Held',
    ]);
    expect(
      [...container.querySelectorAll('[data-jg-project]')].map((row) =>
        row.getAttribute('data-jg-project')
      )
    ).toEqual([
      'wf',
      '多Agent',
      'agentCPM',
      'dot-radar',
      'Boundary',
      'Old',
      '投顾',
      '心里',
      'Held',
    ]);
  }
);

it.each(['sidebar', 'desktop', 'mobile'] as const)(
  'folds paused and inactive projects in the %s view and shows their cards when opened',
  async (view) => {
    await render(view);
    for (const [project, title] of [
      ['心里', 'held-recent'],
      ['Held', 'held-history'],
      ['Old', 'old-history'],
    ]) {
      const row = container.querySelector<HTMLButtonElement>(
        `button[data-jg-project="${project}"]`
      )!;
      expect(row.getAttribute('aria-expanded')).toBe('false');
      const allStatusOpen = () =>
        view === 'mobile' &&
        container.querySelector('[data-filter="all"]')?.getAttribute('aria-pressed') === 'true';
      // 手机的状态列表不跟项目行收起走。暂停项目里仍在跑的卡，行收着也算进默认视图。
      const staysInMobileList = view === 'mobile' && title === 'held-recent';
      if (!allStatusOpen() && !staysInMobileList) expect(container.textContent).not.toContain(title);
      await act(async () => row.click());
      expect(row.getAttribute('aria-expanded')).toBe('true');
      if (view === 'mobile' && !container.textContent?.includes(title)) {
        const all = container.querySelector<HTMLButtonElement>('[data-filter="all"]');
        await act(async () => all?.click());
        if (!container.textContent?.includes(title)) {
          const older = [...container.querySelectorAll('button')].find((button) =>
            (button.textContent ?? '').includes('更早的')
          );
          await act(async () => older?.click());
        }
      }
      expect(container.textContent).toContain(title);
      const openRow = container.querySelector<HTMLButtonElement>(
        `button[data-jg-project="${project}"]`
      )!;
      await act(async () => openRow.click());
      expect(
        container.querySelector(`button[data-jg-project="${project}"]`)?.getAttribute('aria-expanded')
      ).toBe('false');
      if (!allStatusOpen() && !staysInMobileList) expect(container.textContent).not.toContain(title);
    }
  }
);

it('focuses the current session project in the sidebar and lets the user return to all projects', async () => {
  await render('sidebar', 'wf-card-held-history');
  const projects = () =>
    [...container.querySelectorAll('[data-jg-project]')].map((row) =>
      row.getAttribute('data-jg-project')
    );
  expect(projects()).toEqual(['Held']);
  expect(container.textContent).toContain('held-history');

  const all = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === '全部'
  );
  await act(async () => all!.click());
  expect(projects()[0]).toBe('wf');
  expect(container.querySelector('[data-jg-project="Held"]')?.getAttribute('aria-expanded')).toBe(
    'false'
  );
});
