// @vitest-environment jsdom
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { MachineId } from '@lody/shared';
import { createStore, Provider } from 'jotai';
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { version } from '../../../apps/electron/package.json';
import {
  lodyConnectionProbeUrlAtom,
  lodyControlConnectionStateAtom,
} from '../src/atoms/control-connection';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { SessionSyncRecovery } from '../src/components/sessions/session-sync-recovery';
import { SlowNetworkBanner } from '../src/components/slow-network-banner';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';
import { createRoomSyncTracker } from '../src/providers/room-sync-tracker';

import { openJiangongBrainTab } from './jiangong-test-navigation';
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let MobileAboutSettings: typeof import('../src/components/mobile/mobile-about-settings').MobileAboutSettings;
let LoroSidebar: typeof import('../src/components/loro-sidebar').LoroSidebar;
let JiangongView: typeof import('../src/components/jiangong/project-board').JiangongView;

beforeAll(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('__APP_VERSION__', version);
  vi.stubGlobal('__GIT_COMMIT__', 'abcdef12');
  vi.stubGlobal('__BUILD_DATE__', '2026-12-06T03:00:00+08:00');
  ({ MobileAboutSettings } = await import('../src/components/mobile/mobile-about-settings'));
  ({ LoroSidebar } = await import('../src/components/loro-sidebar'));
  ({ JiangongView } = await import('../src/components/jiangong/project-board'));
}, 30_000);

afterAll(() => vi.unstubAllGlobals());

beforeEach(async () => {
  await initI18n('zh_CN');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function mount(element: ReactElement) {
  await act(async () => root.render(element));
}

it('renders the release version on the localized mobile About page', async () => {
  await mount(<MobileAboutSettings />);
  expect(container.textContent).toContain(`版本${version}`);
  expect(container.textContent).toContain('abcdef12');
  expect(container.textContent).toContain('GMT+8');
});

it('keeps the complete upstream code visible after session recovery', async () => {
  const tracker = createRoomSyncTracker('int2-recovery');
  const code = 'UPSTREAM-v2.error:retry_later';
  const detail = `Failed to join doc room int2-recovery: ${code}`;
  try {
    tracker.markFirstSyncFailed(new Error(detail));
    tracker.markFirstSyncFailed(new Error('Generic retry failure'));
    tracker.markFirstSynced();

    await mount(<SessionSyncRecovery recovery={tracker.getSyncRecovery()} />);
    expect(container.querySelector('summary')?.textContent).toContain(code);
    expect(container.querySelector('details p')?.textContent).toBe(detail);
  } finally {
    tracker.dispose();
  }
});

it('shows the Chinese data saver banner after three slow HTTP probes', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const store = createStore();
  const originalObserver = globalThis.PerformanceObserver;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local HTTP port');
    store.set(lodyConnectionProbeUrlAtom, `http://127.0.0.1:${address.port}/probe`);
    store.set(lodyControlConnectionStateAtom, 'online');
    // Node’s observer reports real HTTP timing, outside this test’s fake clock.
    vi.stubGlobal('PerformanceObserver', undefined);
    vi.useFakeTimers({ toFake: ['performance'] });
    let pending = once(server, 'request');
    await mount(
      <Provider store={store}>
        <SlowNetworkBanner />
      </Provider>
    );
    for (let sample = 0; sample < 3; sample += 1) {
      const [, response] = await pending;
      pending = once(server, 'request');
      await act(async () => {
        vi.advanceTimersByTime(2_000);
        response.end('ok');
        await pending;
      });
    }
    expect(container.querySelector('[role="status"]')?.textContent).toBe('网慢，已切省流');
  } finally {
    await act(() => store.set(lodyConnectionProbeUrlAtom, null));
    vi.stubGlobal('PerformanceObserver', originalObserver);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

it('gives the mobile chat search its Chinese placeholder and accessible name', async () => {
  const html = renderToStaticMarkup(
    <ForceMobileLayoutProvider force>
      <LoroSidebar
        workspaceName="测试工作区"
        userEmail="fixture@example.test"
        workspaces={[]}
        currentWorkspaceId="test"
        repoSections={[]}
        chats={[]}
        onSearchQueryChange={() => {}}
      />
    </ForceMobileLayoutProvider>
  );
  const page = new DOMParser().parseFromString(html, 'text/html');
  expect(page.querySelector('input[placeholder="搜索会话"][aria-label="搜索会话"]')).not.toBeNull();
});

it('shows the supervisor project without the legacy 项目经理 wording', async () => {
  const store = createStore();
  store.set(machineMetaCacheAtom, {
    fixture: {
      id: 'fixture-machine' as MachineId,
      name: 'Fixture',
      cliVersion: '0.0.1',
      os: 'darwin',
      sessions: [],
      wfBoard: {
        cards: [
          {
            card: 'int2-card',
            project: '心里',
            owner: '心里项目经理',
            title: '合成任务',
            status: 'running',
            tone: 'run',
            updatedAt: Math.floor(Date.now() / 1000),
            lastOutputAt: Math.floor(Date.now() / 1000),
          },
        ],
      },
    },
  });
  const platform = createLocalPlatformProvider({
    session: createStaticStore({ status: 'unauthenticated' }),
    workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
  });
  const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
  await mount(
    <Provider store={store}>
      <PlatformContext.Provider value={platform}>
        <LocalPlatformAuthProvider authClient={createLodyAuthClient()}>
          <RouterContextProvider router={router}>
            <ForceMobileLayoutProvider force>
              <JiangongView />
            </ForceMobileLayoutProvider>
          </RouterContextProvider>
        </LocalPlatformAuthProvider>
      </PlatformContext.Provider>
    </Provider>
  );
  await openJiangongBrainTab(container);
  expect(container.querySelector('[data-jg-project="心里"]')?.textContent).toContain('心里');
  expect(container.textContent).not.toContain('项目经理');
});

it('writes and confirms the archive from the menu, and rolls back a rejected confirmation', async () => {
  const { runArchiveServerConfirmation } = await import('./fixtures/archive-server-confirm');
  await runArchiveServerConfirmation(7);
}, 20_000);

it('replays two offline messages in order and once across three reconnects', async () => {
  const { runReconnectMessageCatchup } = await import('./fixtures/reconnect-message-catchup');
  await runReconnectMessageCatchup(16);
}, 20_000);
