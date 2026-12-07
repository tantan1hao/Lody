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
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { JiangongCardsView } from '../src/components/jiangong/jiangong-view';
import { JiangongView } from '../src/components/jiangong/project-board';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => vi.unstubAllGlobals());

const projects = ['心里', '多Agent', 'agentCPM', '投顾', '收件箱'];
const fixtures = [
  ['心里', '心里项目经理'],
  ['多Agent', '多Agent项目经理'],
  ['agentCPM', 'agentCPM项目经理'],
  ['投顾', '投顾项目助手'],
  ['总助', '总助'],
  ['PDRS', 'PDRS项目助手'],
];

it.each([
  { name: '监工', View: JiangongCardsView },
  { name: '项目看板', View: JiangongView },
])('$name uses project names and describes result delivery failures', async ({ View }) => {
  const time = Math.floor(Date.now() / 1000);
  const cards: WfCardMeta[] = fixtures.map(([project, owner], index) => ({
    card: `fixture-${index}`,
    title: `测试任务 ${index}`,
    project,
    owner,
    status: 'done',
    tone: 'ok',
    updatedAt: time - index,
    ...(index === 0 ? { cbFail: true, callback: 'fixture offline' } : {}),
  }));
  const store = createStore();
  const machine: MachineMeta & { wfBoard: { cards: WfCardMeta[] } } = {
    id: 'fixture-machine' as MachineMeta['id'],
    name: 'Fixture',
    cliVersion: '0.0.1',
    os: 'darwin',
    sessions: [],
    wfBoard: { cards },
  };
  store.set(machineMetaCacheAtom, { fixture: machine });

  const platform = createLocalPlatformProvider({
    session: createStaticStore({ status: 'unauthenticated' }),
    workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
  });
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const container = document.createElement('div');
  const root = createRoot(container);
  document.body.append(container);
  try {
    await act(async () => {
      root.render(
        <Provider store={store}>
          <PlatformContext.Provider value={platform}>
            <LocalPlatformAuthProvider authClient={createLodyAuthClient()}>
              <RouterContextProvider router={router}>
                <ForceMobileLayoutProvider force={false}>
                  <View />
                </ForceMobileLayoutProvider>
              </RouterContextProvider>
            </LocalPlatformAuthProvider>
          </PlatformContext.Provider>
        </Provider>
      );
    });
    expect(container.innerHTML.match(/项目经理|项目助手|PDRS/g)).toBeNull();
    if (View === JiangongView) await openJiangongBrainTab(container);
    const headings = [...container.querySelectorAll('[data-jg-project]')];
    for (const project of projects) {
      expect(headings.some((heading) => heading.textContent?.includes(project)), project).toBe(true);
    }
    expect(container.textContent).toContain('结果没送到 cc');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
