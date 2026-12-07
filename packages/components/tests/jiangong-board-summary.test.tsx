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
  {
    ...card('投顾', 'approval', 60),
    status: 'needs_input',
    tone: 'wait',
    detail: '回 是/否：发不发给子健',
  },
  card('心里', 'implementation', 10, true),
  { ...card('心里', 'queued-review', 5), status: 'queued', tone: 'off', after: ['implementation'] },
  {
    ...card('多Agent', 'blocked', 1801),
    status: 'blocked',
    tone: 'wait',
    blocker: '执行器缺少测试依赖',
  },
  { ...card('agentCPM', 'delivery', 60), previewHtml: 'https://example.test/report' },
  {
    ...card('agentCPM', 'reviewed', 90),
    status: 'pass',
    label: '验收通过',
    verdictCard: 'review-pass',
  },
  { ...card('agentCPM', 'review-pass', 80), status: 'pass', kind: '验收', of: 'reviewed' },
  { ...card('agentCPM', 'returned', 90), status: 'review_fail', tone: 'off', autoFix: 'done' },
  card('agentCPM', 'old-delivery', day + 1),
  { ...card('agentCPM', 'self-check', 12), status: 'pass', label: '自测通过·验收中' },
];

const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const authClient = createLodyAuthClient();

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

async function render(view: 'desktop' | 'mobile') {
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
                <JiangongView />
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

it.each(['desktop', 'mobile'] as const)(
  'opens the project flow and keeps the summary in the brain tab on %s',
  async (view) => {
    await render(view);
    expect(container.querySelector('[data-jg-flow]')).not.toBeNull();
    expect(container.querySelector('[data-jg-overview]')).toBeNull();
    await openJiangongBrainTab(container);
    const metrics = container.querySelector('[data-jg-overview]')!;
    expect([...metrics.children].map((item) => item.textContent)).toEqual([
      '要你处理1',
      '在跑1',
      '今天交付2',
      '今天打回1',
    ]);
    const rows = [...container.querySelectorAll<HTMLButtonElement>('button[data-jg-project]')];
    expect(rows[0]?.dataset.jgProject).toBe('投顾');
    expect(rows[0]?.textContent).toContain('回 是/否：发不发给子健');
    const blocked = rows.find((row) => row.dataset.jgProject === '多Agent');
    expect(blocked?.textContent).toContain('执行器缺少测试依赖');
    expect(blocked?.parentElement?.className).toContain('bg-amber-500/10');
    expect(container.querySelector('a[href="https://example.test/report"]')?.textContent).toBe(
      '交付物'
    );
    expect(container.textContent).not.toContain('queued-review');

    const project = rows.find((row) => row.dataset.jgProject === '心里')!;
    await act(async () => project.click());
    expect(container.querySelector('[data-jg-overview]')).toBeNull();
    if (view === 'mobile') {
      const graph = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === '查看流程图'
      )!;
      await act(async () => graph.click());
    }
    expect(container.querySelector('[data-dag-node]')).not.toBeNull();
    expect(container.textContent).toContain('第 1 步');
    expect(container.textContent).toContain('implementation');
  }
);
