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

const now = new Date('2026-12-04T03:16:02Z');
const nowSec = now.getTime() / 1000;

// Status/label/tone and rounded relative times from the 12-04 board snapshot.
// Identifiers and display text are synthetic. Only fields used by the board remain.
const fixtures = [
  ['review', 'agentCPM', 'review_fail', '验收没过', 'bad', 16],
  ['review-old', 'agentCPM', 'review_fail', '验收没过', 'bad', 57],
  ['review-fixed', 'agentCPM', 'review_fail', '已交回返修', 'off', 16],
  ['mirrored-review', 'agentCPM', 'pass', '验收没过', 'bad', 13],
  ['review-incomplete', 'dot-radar', 'pass', '验收没验全', 'warn', 12],
  ['incomplete', 'dot-radar', 'review_fail', '没验全', 'warn', 18],
  ['decision', 'dot-radar', 'needs_input', '等你', 'wait', 25],
  ['decision-archived', 'dot-radar', 'needs_input', '等你', 'wait', 26],
  ['failure', '心里', 'fail', '没过', 'bad', 19],
  ['success', 'agentCPM', 'pass', '验收通过', 'ok', 12],
  ['self-check', 'agentCPM', 'pass', '自测通过', 'ok', 13],
  ['passed', 'agentCPM', 'pass', '通过', 'ok', 20],
  ['running', 'Lody', 'running', '在跑', 'run', 0],
  ['error', 'Lody', 'error', '出错', 'bad', 1],
  ['bad-command', 'Lody', 'bad_accept', '验收命令有错', 'bad', 1],
  ['timeout', 'Lody', 'timeout', '超时', 'bad', 25],
  ['stopped', 'Lody', 'stopped', '已停', 'off', 1],
  ['lost', 'Lody', 'lost', 'lost', 'off', 20],
  ['review-error', 'Lody', 'review_error', 'review_error', 'off', 24],
] as const;

const cards: WfCardMeta[] = fixtures.map(([card, project, status, label, tone, hours]) => ({
  card, project, status, label, tone, title: `测试卡 ${card}`, updatedAt: nowSec - hours * 3600,
  lastOutputAt: status === 'running' ? nowSec : undefined,
}));

const platform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const authClient = createLodyAuthClient();

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;

async function render(view: 'desktop' | 'mobile', boardCards = cards) {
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
      wfBoard: { cards: boardCards, holds: [] },
    };
  store.set(machineMetaCacheAtom, { fixture: { ...machine, 'wfHidden:decision-archived': 'yes' } });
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


function button(label: RegExp): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((item) => label.test(item.textContent ?? ''));
  expect(found, `button matching ${label}`).toBeDefined();
  return found!;
}

async function click(label: RegExp) {
  await act(async () => button(label).click());
}

function shownCards() {
  return [...container.querySelectorAll('[data-card-id]')].map((row) => row.getAttribute('data-card-id')).sort();
}

it.each(['desktop', 'mobile'] as const)('shows exactly the counted cards on %s', async (view) => {
  await render(view);
  await openJiangongBrainTab(container);
  await click(/^要你处理4$/);
  expect(button(/^4 要你看$/).getAttribute('aria-pressed')).toBe('true');
  expect(shownCards()).toEqual(['decision', 'failure', 'mirrored-review', 'review']);
});

it('explains the criteria beside the button and exposes the same text to assistive technology', async () => {
  await render('desktop');
  await openJiangongBrainTab(container);
  await click(/^要你处理4$/);
  const toggle = button(/^4 要你看$/);
  const hint = document.getElementById(toggle.getAttribute('aria-describedby') ?? '');
  expect(hint?.textContent).toBe('等你定，或近 24 小时验收没过、失败停线');
});

it.each(['desktop', 'mobile'] as const)('restores the normal board on %s when toggled off', async (view) => {
  await render(view);
  await openJiangongBrainTab(container);
  const initialBoard = container.textContent;
  await click(/^要你处理4$/);
  expect(shownCards()).toHaveLength(4);
  await click(/^4 要你看$/);
  expect(button(/^要你处理4$/).disabled).toBe(false);
  expect(container.textContent).toBe(initialBoard);
});

it.each(['desktop', 'mobile'] as const)('intersects the attention list with the selected project on %s', async (view) => {
  await render(view);
  await openJiangongBrainTab(container);
  await click(/^要你处理4$/);
  await click(/^agentCPM2$/);
  expect(button(/^2 要你看$/).getAttribute('aria-pressed')).toBe('true');
  expect(shownCards()).toEqual(['mirrored-review', 'review']);
  await click(/^全部$/);
  expect(container.querySelector('[data-jg-flow]')).not.toBeNull();
  await openJiangongBrainTab(container);
  expect(button(/^要你处理4$/).disabled).toBe(false);
  expect(shownCards()).toEqual([]);
});

it('shows an inert empty count and lets an active filter close after changing to an empty project', async () => {
  await render('mobile');
  await openJiangongBrainTab(container);
  await click(/^要你处理4$/);
  await click(/^Lody1$/);
  expect(shownCards()).toEqual([]);
  await click(/^没有要你看的$/);
  expect(button(/^没有要你看的$/).disabled).toBe(true);
  await click(/^没有要你看的$/);
  expect(button(/^没有要你看的$/).getAttribute('aria-pressed')).toBe('false');
});

it('omits an archived board card that otherwise needs a decision', async () => {
  await render('mobile');
  await openJiangongBrainTab(container);
  await click(/^要你处理4$/);
  await click(/^dot-radar1$/);
  expect(button(/^1 要你看$/).getAttribute('aria-pressed')).toBe('true');
  expect(shownCards()).toEqual(['decision']);
});


it('drops a failed card once its replacement in another project passes', async () => {
  const replacement: WfCardMeta = {
    card: 'successor',
    project: 'Lody',
    status: 'pass',
    label: '验收通过',
    tone: 'ok',
    from: 'review',
    updatedAt: nowSec,
  };
  await render('desktop', [...cards, replacement]);
  await openJiangongBrainTab(container);
  await click(/^要你处理3$/);
  expect(shownCards()).toEqual(['decision', 'failure', 'mirrored-review']);
  await click(/^agentCPM1$/);
  expect(shownCards()).toEqual(['mirrored-review']);
});
