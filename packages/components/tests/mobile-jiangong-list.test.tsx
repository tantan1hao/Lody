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
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { JiangongView } from '../src/components/jiangong/project-board';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';
import {
  MobileJiangongScreen,
  type MobileJiangongCard,
} from '../src/components/mobile/mobile-jiangong-screen';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function card(
  partial: Pick<MobileJiangongCard, 'id' | 'title' | 'status'> & Partial<MobileJiangongCard>
): MobileJiangongCard {
  return {
    project: '心里',
    sessionId: 'sess-' + partial.id,
    ...partial,
  };
}

function titles(host: HTMLElement): string[] {
  return [...host.querySelectorAll('[data-card-title]')].map((node) => node.textContent ?? '');
}

function chip(host: HTMLElement, name: string): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>(`[data-filter="${name}"]`);
  if (!button) throw new Error('missing filter ' + name);
  return button;
}

describe('mobile jiangong list', () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    host?.remove();
    host = undefined;
    root = undefined;
    vi.unstubAllGlobals();
  });

  async function render(cards: readonly MobileJiangongCard[]) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        createElement(MobileJiangongScreen, {
          cards,
          nowMs: NOW,
          onBack: () => {},
          onOpen: () => {},
        }) as ReactElement
      );
    });
    return host;
  }

  it('renders the card id, relative time, and status tone classes', async () => {
    const view = await render([
      card({
        id: 'run-1',
        cardId: 'lody-1203-ux03',
        project: '心里',
        title: '修监工列表',
        status: '在跑',
        tone: 'run',
        updatedAt: Math.floor((NOW - 3 * MIN) / 1000),
      }),
      card({
        id: 'wait-1',
        cardId: 'lody-1203-wait',
        title: '等你确认',
        status: '等你',
        tone: 'wait',
        updatedAt: Math.floor((NOW - 2 * DAY) / 1000),
      }),
      card({
        id: 'warn-1',
        cardId: 'lody-1203-warn',
        title: '验收缺一项',
        status: '没验全',
        tone: 'warn',
        updatedAt: Math.floor((NOW - 10 * MIN) / 1000),
      }),
      card({
        id: 'bad-1',
        cardId: 'lody-1203-bad',
        title: '验收没过',
        status: '没过',
        tone: 'bad',
        updatedAt: Math.floor((NOW - 20 * MIN) / 1000),
      }),
      card({
        id: 'ok-1',
        cardId: 'lody-1203-ok',
        title: '已经通过',
        status: '通过',
        tone: 'ok',
        updatedAt: Math.floor((NOW - 30 * MIN) / 1000),
      }),
      card({
        id: 'queue-1',
        cardId: 'lody-1203-queue',
        title: '还在排队',
        status: '排队',
        tone: 'off',
        updatedAt: Math.floor((NOW - 40 * MIN) / 1000),
      }),
    ]);

    expect(view.querySelector('[data-card-id="lody-1203-ux03"]')?.className).toContain('font-mono');
    expect(view.textContent).toContain('3 分钟前');
    expect(view.textContent).toContain('2 天前');

    await act(async () => {
      chip(view, 'all').click();
    });

    const badge = (status: string) => view.querySelector(`[data-status="${status}"]`);
    expect(badge('在跑')?.className).toContain('bg-status-running-bg');
    expect(badge('在跑')?.className).toContain('text-status-running');
    expect(badge('等你')?.className).toContain('bg-primary');
    expect(badge('等你')?.className).toContain('text-primary-foreground');
    expect(badge('没验全')?.className).toContain('bg-status-running-bg');
    expect(badge('没验全')?.className).toContain('text-status-warning');
    expect(badge('没过')?.className).toContain('bg-status-fail-bg');
    expect(badge('没过')?.className).toContain('text-status-fail');
    expect(badge('通过')?.className).toContain('bg-status-pass-bg');
    expect(badge('通过')?.className).toContain('text-status-pass');
    expect(badge('排队')?.textContent).toBe('排队');
    expect(view.textContent).toContain('等空位');
  });

  it('counts filters, starts on 等你 plus 在跑, and switches to one status', async () => {
    const view = await render([
      card({ id: 'b', title: '在跑乙', status: '在跑', tone: 'run', updatedAt: Math.floor(NOW / 1000) }),
      card({ id: 'a', title: '等你甲', status: '等你', tone: 'wait', updatedAt: Math.floor(NOW / 1000) }),
      card({ id: 'c', title: '没过丙', status: '没过', tone: 'bad', updatedAt: Math.floor(NOW / 1000) }),
      card({ id: 'd', title: '没过丁', status: '没过', tone: 'bad', updatedAt: Math.floor(NOW / 1000) }),
      card({ id: 'e', title: '没过戊', status: '没过', tone: 'bad', updatedAt: Math.floor(NOW / 1000) }),
      card({ id: 'f', title: '通过己', status: '通过', tone: 'ok', updatedAt: Math.floor(NOW / 1000) }),
    ]);

    expect(chip(view, 'wait').textContent?.replace(/\s+/g, ' ').trim()).toBe('等你 1');
    expect(chip(view, 'run').textContent?.replace(/\s+/g, ' ').trim()).toBe('在跑 1');
    expect(chip(view, 'bad').textContent?.replace(/\s+/g, ' ').trim()).toBe('没过 3');
    expect(chip(view, 'all').textContent?.replace(/\s+/g, ' ').trim()).toBe('全部 6');
    expect(chip(view, 'wait').getAttribute('aria-pressed')).toBe('true');
    expect(chip(view, 'run').getAttribute('aria-pressed')).toBe('true');
    expect(chip(view, 'wait').className).toContain('min-h-11');
    expect(titles(view)).toEqual(['等你甲', '在跑乙']);

    await act(async () => {
      chip(view, 'bad').click();
    });
    expect(chip(view, 'bad').getAttribute('aria-pressed')).toBe('true');
    expect(chip(view, 'wait').getAttribute('aria-pressed')).toBe('false');
    expect(titles(view)).toEqual(['没过丙', '没过丁', '没过戊']);
    expect(view.querySelectorAll('[data-status="没过"]')).toHaveLength(3);
  });

  it('counts a failed card from a collapsed project in 没过', async () => {
    const recent = Math.floor(NOW / 1000);
    const view = await render([
      card({ id: 'run', project: 'Lody', title: 'lody-run', status: '在跑', tone: 'run', updatedAt: recent }),
      card({
        id: 'a',
        cardId: 'lody-bad-a',
        project: 'Lody',
        title: 'lody-bad-a',
        status: '没过',
        tone: 'bad',
        updatedAt: recent,
      }),
      card({
        id: 'b',
        cardId: 'lody-bad-b',
        project: 'Lody',
        title: 'lody-bad-b',
        status: '没过',
        tone: 'bad',
        updatedAt: recent,
      }),
      card({
        id: 'c',
        cardId: 'xinli-bad-c',
        project: '心里',
        title: 'xinli-bad-c',
        status: '没过',
        tone: 'bad',
        folded: true,
        updatedAt: recent,
      }),
    ]);

    expect(chip(view, 'bad').textContent?.replace(/\s+/g, ' ').trim()).toBe('没过 3');
    expect(titles(view)).toEqual(['lody-run']);

    await act(async () => {
      chip(view, 'bad').click();
    });
    expect(titles(view)).toEqual(['lody-bad-a', 'lody-bad-b', 'xinli-bad-c']);
    expect(view.querySelectorAll('[data-status="没过"].text-status-fail')).toHaveLength(3);
  });

  it('defaults to 全部 when nothing is 等你 or 在跑', async () => {
    const view = await render([
      card({ id: 'bad', title: '只有没过', status: '没过', tone: 'bad', updatedAt: Math.floor(NOW / 1000) }),
      card({ id: 'ok', title: '只有通过', status: '通过', tone: 'ok', updatedAt: Math.floor(NOW / 1000) }),
    ]);
    expect(chip(view, 'all').getAttribute('aria-pressed')).toBe('true');
    expect(chip(view, 'wait').getAttribute('aria-pressed')).toBe('false');
    expect(chip(view, 'run').getAttribute('aria-pressed')).toBe('false');
    expect(titles(view)).toEqual(['只有没过', '只有通过']);
  });

  it('folds cards older than 7 days under 全部', async () => {
    const view = await render([
      card({
        id: 'fresh',
        title: '六天内',
        status: '通过',
        tone: 'ok',
        updatedAt: Math.floor((NOW - 6 * DAY) / 1000),
      }),
      card({
        id: 'edge',
        title: '正好七天',
        status: '已停',
        tone: 'off',
        updatedAt: Math.floor((NOW - 7 * DAY) / 1000),
      }),
      card({
        id: 'old-a',
        title: '八天前',
        status: '已停',
        tone: 'off',
        updatedAt: Math.floor((NOW - 8 * DAY) / 1000),
      }),
      card({
        id: 'old-b',
        title: '十天前',
        status: '没过',
        tone: 'bad',
        superseded: true,
        updatedAt: Math.floor((NOW - 10 * DAY) / 1000),
      }),
      card({
        id: 'old-bad',
        title: '仍是这张没过',
        status: '没过',
        tone: 'bad',
        updatedAt: Math.floor((NOW - 9 * DAY) / 1000),
      }),
      card({
        id: 'old-queue',
        title: '仍在排队',
        status: '排队',
        tone: 'off',
        updatedAt: Math.floor((NOW - 12 * DAY) / 1000),
      }),
    ]);

    expect(chip(view, 'all').getAttribute('aria-pressed')).toBe('true');
    expect(titles(view)).toEqual(['六天内', '正好七天', '仍是这张没过', '仍在排队']);
    const older = [...view.querySelectorAll('button')].find((button) =>
      button.textContent?.replace(/\s+/g, ' ').includes('更早的 2 张')
    );
    expect(older).toBeTruthy();
    expect(older?.className).toContain('min-h-11');

    await act(async () => {
      older?.click();
    });
    expect(titles(view)).toEqual(['六天内', '正好七天', '仍是这张没过', '仍在排队', '八天前', '十天前']);
  });

  it('keeps an 8-day 等你 and 在跑 in the count, the default view, and out of 更早的', async () => {
    const old = Math.floor((NOW - 8 * DAY) / 1000);
    const view = await render([
      card({
        id: 'wait',
        cardId: 'xinli-rv5-wait',
        project: '心里',
        title: '等你确认',
        status: '等你',
        tone: 'wait',
        folded: true,
        updatedAt: old,
      }),
      card({
        id: 'run',
        cardId: 'xinli-rv5-run',
        project: '心里',
        title: '仍在跑',
        status: '在跑',
        tone: 'run',
        folded: true,
        updatedAt: old,
      }),
      card({
        id: 'ok',
        project: 'Lody',
        title: '近期通过',
        status: '通过',
        tone: 'ok',
        updatedAt: Math.floor((NOW - 3 * MIN) / 1000),
      }),
    ]);

    expect(chip(view, 'wait').textContent?.replace(/\s+/g, ' ').trim()).toBe('等你 1');
    expect(chip(view, 'run').textContent?.replace(/\s+/g, ' ').trim()).toBe('在跑 1');
    expect(chip(view, 'wait').getAttribute('aria-pressed')).toBe('true');
    expect(chip(view, 'run').getAttribute('aria-pressed')).toBe('true');
    expect(chip(view, 'all').getAttribute('aria-pressed')).toBe('false');
    expect(titles(view)).toEqual(['等你确认', '仍在跑']);

    await act(async () => {
      chip(view, 'wait').click();
    });
    expect(titles(view)).toEqual(['等你确认']);

    await act(async () => {
      chip(view, 'all').click();
    });
    expect(titles(view)).toEqual(['等你确认', '仍在跑', '近期通过']);
    expect([...view.querySelectorAll('button')].some((button) => (button.textContent ?? '').includes('更早的'))).toBe(
      false
    );
  });

  it('keeps the page from scrolling sideways at a phone width', async () => {
    const view = await render([
      card({
        id: 'wide',
        cardId: 'lody-1203-ux03-very-long-card',
        project: '一个很长的项目名称用来占满一行',
        title: '标题也可以很长但是往下折行',
        status: '在跑',
        tone: 'run',
        updatedAt: Math.floor(NOW / 1000),
      }),
    ]);
    view.style.width = '390px';
    const section = view.querySelector('section');
    expect(section?.className).toContain('overflow-x-hidden');
    expect(section?.className).toContain('min-w-0');
    expect(view.innerHTML).not.toContain('overflow-x-scroll');
    const filters = view.querySelector('[data-jiangong-filters]');
    expect(filters).toBeTruthy();
    expect((filters as HTMLElement).style.overflowX).toBe('auto');
  });
});

const boardNow = new Date('2026-12-03T08:00:00Z');
const boardNowSec = boardNow.getTime() / 1000;
const boardDay = 86400;

function boardCard(project: string, id: string, age: number, running = false): WfCardMeta {
  return {
    card: id,
    project,
    owner: `${project} PM`,
    title: id,
    status: running ? 'running' : 'done',
    tone: running ? 'run' : 'ok',
    updatedAt: boardNowSec - age,
  };
}

describe('paused project history on the mobile board', () => {
  let boardHost: HTMLDivElement | undefined;
  let boardRoot: Root | undefined;

  afterEach(async () => {
    await act(async () => {
      boardRoot?.unmount();
    });
    boardHost?.remove();
    boardHost = undefined;
    boardRoot = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('counts a paused 心里 project in 全部 and folds its 8-day card', async () => {
    vi.setSystemTime(boardNow);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const platform = createLocalPlatformProvider({
      session: createStaticStore({ status: 'unauthenticated' }),
      workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
    });
    const store = createStore();
    const machine: MachineMeta & { wfBoard: { cards: WfCardMeta[]; holds: { project: string }[] } } = {
      id: 'fixture-machine' as MachineMeta['id'],
      name: 'Fixture',
      cliVersion: '0.0.1',
      os: 'darwin',
      sessions: [],
      wfBoard: {
        cards: [
          boardCard('Lody', 'lody-running-fixture', 180, true),
          boardCard('心里', 'xinli-recent-fixture', 300),
          boardCard('心里', 'xinli-old-fixture', 8 * boardDay),
        ],
        holds: [{ project: '心里' }],
      },
    };
    store.set(machineMetaCacheAtom, { fixture: machine });
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
    boardHost = document.createElement('div');
    document.body.appendChild(boardHost);
    boardRoot = createRoot(boardHost);
    await act(async () => {
      boardRoot?.render(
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
    });

    const buttons = () => [...boardHost!.querySelectorAll('button')];
    expect(boardHost.textContent).toContain('lody-running-fixture');
    expect(boardHost.textContent).not.toContain('xinli-recent-fixture');
    expect(boardHost.textContent).not.toContain('xinli-old-fixture');
    expect(boardHost.querySelector('button[data-jg-project="心里"]')?.getAttribute('aria-expanded')).toBe(
      'false'
    );

    const all = buttons().find((button) => button.getAttribute('data-filter') === 'all');
    expect(all?.textContent?.replace(/\s+/g, ' ').trim()).toBe('全部 3');
    expect(
      buttons()
        .find((button) => button.getAttribute('data-filter') === 'run')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('在跑 1');
    await act(async () => {
      all?.click();
    });
    expect(boardHost.textContent).toContain('xinli-recent-fixture');
    expect(boardHost.textContent).not.toContain('xinli-old-fixture');
    const older = buttons().find((button) => /^更早的 \d+ 张$/.test(button.textContent ?? ''));
    expect(older?.textContent?.replace(/\s+/g, ' ').trim()).toBe('更早的 1 张');
    await act(async () => {
      older?.click();
    });
    expect(boardHost.textContent).toContain('xinli-old-fixture');
  });

  async function renderBoard(cards: WfCardMeta[], holds: { project: string }[]) {
    vi.setSystemTime(boardNow);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const platform = createLocalPlatformProvider({
      session: createStaticStore({ status: 'unauthenticated' }),
      workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
    });
    const store = createStore();
    const machine: MachineMeta & { wfBoard: { cards: WfCardMeta[]; holds: { project: string }[] } } = {
      id: 'fixture-machine' as MachineMeta['id'],
      name: 'Fixture',
      cliVersion: '0.0.1',
      os: 'darwin',
      sessions: [],
      wfBoard: { cards, holds },
    };
    store.set(machineMetaCacheAtom, { fixture: machine });
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
    boardHost = document.createElement('div');
    document.body.appendChild(boardHost);
    boardRoot = createRoot(boardHost);
    await act(async () => {
      boardRoot?.render(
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
    });
  }

  it('keeps an 8-day waiting card when its project is inactive', async () => {
    await renderBoard(
      [
        { ...boardCard('心里', 'xinli-rv5-wait', 8 * boardDay), tone: 'wait', status: 'waiting', title: '等你确认' },
        { ...boardCard('Lody', 'lody-rv5-done', 180), tone: 'ok', status: 'done', title: '近期通过' },
      ],
      []
    );
    const wait = boardHost!.querySelector<HTMLButtonElement>('button[data-filter="wait"]');
    const ids = () => [...boardHost!.querySelectorAll('[data-card-id]')].map((node) => node.textContent?.trim());
    expect(boardHost!.querySelector('button[data-jg-project="心里"]')?.getAttribute('aria-expanded')).toBe('false');
    expect({
      chip: wait?.textContent?.replace(/\s+/g, ' ').trim(),
      pressed: wait?.getAttribute('aria-pressed'),
      cards: ids(),
    }).toEqual({ chip: '等你 1', pressed: 'true', cards: ['xinli-rv5-wait'] });
    await act(async () => {
      wait?.click();
    });
    expect(ids()).toEqual(['xinli-rv5-wait']);
    const all = boardHost!.querySelector<HTMLButtonElement>('button[data-filter="all"]');
    await act(async () => {
      all?.click();
    });
    expect(ids().slice().sort()).toEqual(['lody-rv5-done', 'xinli-rv5-wait']);
    expect([...boardHost!.querySelectorAll('button')].some((button) => (button.textContent ?? '').includes('更早的'))).toBe(
      false
    );
  });

  it('counts a waiting card inside a paused project', async () => {
    await renderBoard(
      [
        { ...boardCard('心里', 'xinli-paused-wait', 8 * boardDay), tone: 'wait', status: 'waiting', title: '心里等你' },
        { ...boardCard('Lody', 'lody-rv5-done', 180), tone: 'ok', status: 'done', title: '近期通过' },
      ],
      [{ project: '心里' }]
    );
    const wait = boardHost!.querySelector<HTMLButtonElement>('button[data-filter="wait"]');
    expect(boardHost!.querySelector('button[data-jg-project="心里"]')?.getAttribute('aria-expanded')).toBe('false');
    expect(wait?.textContent?.replace(/\s+/g, ' ').trim()).toBe('等你 1');
    expect(wait?.getAttribute('aria-pressed')).toBe('true');
    expect([...boardHost!.querySelectorAll('[data-card-id]')].map((node) => node.textContent?.trim())).toEqual([
      'xinli-paused-wait',
    ]);
  });

  it('counts only the latest card linked by of, even in a collapsed project', async () => {
    await renderBoard(
      [
        boardCard('心里', 'xinli-of-root', 300),
        {
          ...boardCard('心里', 'xinli-of-rv', 240),
          of: 'xinli-of-root',
          status: 'failed',
          tone: 'bad',
        },
        { ...boardCard('心里', 'xinli-of-rv2', 180, true), of: 'xinli-of-rv' },
      ],
      [{ project: '心里' }]
    );
    expect(chip(boardHost!, 'run').textContent).toMatch(/在跑\s+1/);
    expect(chip(boardHost!, 'bad').textContent).toMatch(/没过\s+0/);
    expect(chip(boardHost!, 'all').textContent).toMatch(/全部\s+1/);
    expect([...boardHost!.querySelectorAll('[data-card-id]')].map((node) => node.textContent)).toEqual([
      'xinli-of-rv2',
    ]);
  });

  it('folds an old failed card only after a later card continues it', async () => {
    await renderBoard(
      [
        { ...boardCard('心里', 'xinli-old-bad', 8 * boardDay), tone: 'bad', status: 'failed', title: '旧没过' },
        {
          ...boardCard('心里', 'xinli-next', 2 * boardDay),
          tone: 'ok',
          status: 'done',
          title: '后续',
          from: 'xinli-old-bad',
        },
        { ...boardCard('Lody', 'lody-old-bad', 9 * boardDay), tone: 'bad', status: 'failed', title: '没人接' },
      ],
      []
    );
    const ids = () => [...boardHost!.querySelectorAll('[data-card-id]')].map((node) => node.textContent?.trim());
    expect(ids().slice().sort()).toEqual(['lody-old-bad', 'xinli-next']);
    const older = [...boardHost!.querySelectorAll('button')].find((button) =>
      (button.textContent ?? '').includes('更早的 1 张')
    );
    expect(older).toBeTruthy();
    await act(async () => {
      older?.click();
    });
    expect(ids().slice().sort()).toEqual(['lody-old-bad', 'xinli-next', 'xinli-old-bad']);
  });
});
