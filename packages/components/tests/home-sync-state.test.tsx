// @vitest-environment jsdom

import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { getMachineRoomId, type MachineMeta } from '@lody/shared';
import { createStore, Provider } from 'jotai';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import zhCN from '../../../locales/zh_CN.json';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MobileHomeDashboard } from '../src/components/mobile/mobile-home-dashboard';
import { userAtom } from '../src/atoms';
import {
  lodyControlConnectionStateAtom,
  workspaceMetaReadyAtom,
  workspaceMetaSyncBytesAtom,
} from '../src/atoms/control-connection';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { JiangongView } from '../src/components/jiangong/project-board';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';

const now = new Date('2026-12-04T08:00:00Z');
const at = now.getTime() / 1000;
const owner = 'local:owner';
const machineId = 'fixture-machine' as MachineMeta['id'];
const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});
const authClient = createLodyAuthClient();
const i18n = createInstance();

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

async function render({
  radar = true,
  age = 3,
  syncing = false,
  board = false,
  mobile = true,
} = {}) {
  await i18n.init({
    lng: 'zh_CN',
    keySeparator: false,
    resources: { zh_CN: { translation: zhCN } },
  });
  vi.setSystemTime(now);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  const store = createStore();
  function publish(title: string) {
    const machine = {
      id: machineId,
      name: 'Fixture',
      cliVersion: '0.0.1',
      os: 'darwin',
      ownerUserId: owner,
      sessions: [],
      wfBoard: {
        at: at - age * 60,
        cards: [
          {
            card: 'running-card',
            project: 'Fixture',
            title,
            status: 'running',
            tone: 'run',
            updatedAt: at,
          },
          {
            card: 'finished-card',
            project: 'Fixture',
            title: '已结束任务',
            status: 'done',
            tone: 'ok',
            updatedAt: at,
          },
        ],
      },
      ...(radar
        ? {
            radarCards: {
              at,
              cards: [{ id: 'radar-entry', action: title, sentAt: at, lane: 'now' }],
            },
          }
        : {}),
    } as MachineMeta;
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: machine });
  }
  store.set(userAtom, { id: owner, name: 'Owner', email: 'owner@example.test' });
  store.set(lodyControlConnectionStateAtom, 'online');
  store.set(workspaceMetaReadyAtom, !syncing);
  publish('任务快照');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <Provider store={store}>
        <PlatformContext.Provider value={platform}>
          <LocalPlatformAuthProvider authClient={authClient}>
            <RouterContextProvider router={router}>
              <ForceMobileLayoutProvider force={mobile}>
                <I18nextProvider i18n={i18n}>
                  <MobileHomeDashboard onHandToBrain={() => {}} />
                  {board ? <JiangongView /> : null}
                </I18nextProvider>
              </ForceMobileLayoutProvider>
            </RouterContextProvider>
          </LocalPlatformAuthProvider>
        </PlatformContext.Provider>
      </Provider>
    );
  });
  return { store, publish };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('hides cached radar cards and counts on home and guards supervisor archive during resync', async () => {
  const { store, publish } = await render({ syncing: true, board: true });
  expect(container.textContent?.match(/同步中…/g)).toHaveLength(3);
  expect(container.textContent).not.toContain('任务快照');
  expect(container.textContent).not.toContain('雷达还没连上');
  expect(container.querySelector('[data-home-glance-row]')).toBeNull();
  expect(container.textContent).not.toContain('归档已结束');
  await act(async () => {
    publish('重新拉取的任务');
    store.set(workspaceMetaReadyAtom, true);
  });
  expect(container.querySelector('[data-radar-card]')?.textContent).toContain('重新拉取的任务');
  expect(container.querySelector('[data-home-glance-row="run"]')?.textContent).toContain('在跑 1');
});

it('shows the downloaded metadata amount while the home data is loading', async () => {
  const { store } = await render({ syncing: true });
  const observe = () => container.querySelector('[data-meta-sync-bytes]');
  await act(async () => store.set(workspaceMetaSyncBytesAtom, 1_200_000));
  expect(observe()?.textContent).toMatch(/同步中.*已下载.*1\.2/);
  await act(async () => store.set(workspaceMetaSyncBytesAtom, 23_400_000));
  expect(observe()?.textContent).toMatch(/同步中.*已下载.*23\.4/);
  await act(async () => {
    store.set(workspaceMetaSyncBytesAtom, 0);
    store.set(workspaceMetaReadyAtom, true);
  });
  expect(observe()).toBeNull();
  expect(container.querySelector('[data-home-glance-row="run"]')).not.toBeNull();
});

it('renders radar cards and the board age after sync', async () => {
  await render();
  expect(container.querySelector('[data-radar-card]')?.textContent).toContain('任务快照');
  expect(container.textContent).toContain('数据 3 分钟前');
});

it('shows the disconnected radar message when synced machines have no radar board', async () => {
  await render({ radar: false });
  expect(container.textContent).toContain('雷达还没连上');
});

it('marks fifteen-minute-old data and offers refresh on home and supervisor', async () => {
  await render({ age: 15, board: true, mobile: false });
  expect(container.textContent?.match(/数据旧/g)).toHaveLength(2);
  expect(
    [...container.querySelectorAll('button')].filter((button) => button.textContent === '刷新')
  ).toHaveLength(2);
});
