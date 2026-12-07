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
import { createInstance } from 'i18next';
import { createStore, Provider } from 'jotai';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import zhCN from '../../../locales/zh_CN.json';
import { currentWorkspaceSlugAtom } from '../src/atoms';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { buildHomeGlance } from '../src/components/mobile/mobile-home-glance';
import { RadarHomeList } from '../src/components/mobile/mobile-radar-list';
import { JiangongBoardSummary } from '../src/components/jiangong/board-summary';
import { BrainLaneContent, BrainTaskCard } from '../src/components/jiangong/brain-lane';
import {
  brainDeadlineTime,
  brainLaneCounts,
  countBrainTasks,
  parseBrainTasks,
  sortBrainNeedsYou,
  sortBrainTasks,
} from '../src/components/jiangong/brain-tasks';
import { SidebarBrainTaskSection } from '../src/components/sidebar-brain-tasks';
import { JiangongView } from '../src/components/jiangong/project-board';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';

import { openJiangongBrainTab } from './jiangong-test-navigation';
const NOW_MS = Date.parse('2026-12-07T04:09:00.000Z');
const NOW = new Date(NOW_MS);

const i18n = createInstance();

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh_CN',
    fallbackLng: 'zh_CN',
    keySeparator: false,
    resources: { zh_CN: { translation: zhCN } },
    interpolation: { escapeValue: false },
    initImmediate: false,
  });
});

function mount(node: React.ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    async render() {
      await act(async () => {
        root.render(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

/** 和验收脚本同一份合成台账：3 等长官（1 条带 deadline 和 product）、2 进行中、2 已完成、1 digest。 */
const ledger = parseBrainTasks({
  updatedAt: new Date(NOW_MS - 60_000).toISOString(),
  at: NOW_MS - 60_000,
  tasks: [
    {
      id: 'ask-1',
      title: '今晚的发布窗口要不要等张老师',
      status: '等长官',
      kind: 'ask',
      deadline: '12-07 16:00',
      note: '他只在手机上看，回是或否就行',
      product: '/scratch/report.html',
      updatedAt: new Date(NOW_MS - 10_000).toISOString(),
    },
    { id: 'ask-2', title: '第二件要定', status: '等长官', kind: 'ask' },
    { id: 'result-1', title: '桌面版结果等点头', status: '等长官', kind: 'result' },
    { id: 'run-1', title: '在跑的第一件', status: '进行中', sessionId: 'session-run-1' },
    { id: 'run-2', title: '在跑的第二件', status: '进行中' },
    { id: 'done-1', title: '做完的第一件', status: '已完成' },
    { id: 'done-2', title: '做完的第二件', status: '已完成' },
    { id: 'digest-1', title: '每晚汇总', status: '进行中', kind: 'digest' },
  ],
});

/** 旧流程看板：5 张要你处理的旧卡、1 张在跑的旧卡。 */
const oldCards: WfCardMeta[] = [
  ...[1, 2, 3, 4, 5].map((n) => ({
    card: `verify-1207-old-${n}`,
    project: 'verify',
    title: `旧流程待处理 ${n}`,
    status: 'needs_input',
    tone: 'wait',
    updatedAt: Math.floor(NOW_MS / 1000) - n * 600,
  })),
  {
    card: 'verify-1207-old-run',
    project: 'verify',
    title: '旧流程在跑',
    status: 'running',
    tone: 'run',
    updatedAt: Math.floor(NOW_MS / 1000),
    lastOutputAt: Math.floor(NOW_MS / 1000),
  },
];

describe('brain ledger with the new optional fields', () => {
  it('keeps kind, sessionId, deadline and product, and still parses old rows without them', () => {
    expect(ledger?.tasks.find((t) => t.id === 'ask-1')).toMatchObject({
      kind: 'ask',
      deadline: '12-07 16:00',
      product: '/scratch/report.html',
    });
    expect(ledger?.tasks.find((t) => t.id === 'run-1')?.sessionId).toBe('session-run-1');
    const old = parseBrainTasks({
      updatedAt: new Date(NOW_MS).toISOString(),
      tasks: [{ id: 'old', title: '旧台账', status: '等长官', note: '老字段照常' }],
    });
    expect(old?.tasks[0]).toMatchObject({ title: '旧台账', note: '老字段照常' });
    expect(old?.tasks[0].kind).toBeUndefined();
  });

  it('puts the nightly digest last and keeps 等长官 first', () => {
    const order = sortBrainTasks([
      { id: 'digest', title: 'd', status: '进行中', kind: 'digest' },
      { id: 'done', title: 'x', status: '已完成' },
      { id: 'wait', title: 'w', status: '等长官' },
      { id: 'run', title: 'r', status: '进行中' },
    ]);
    expect(order.map((t) => t.id)).toEqual(['wait', 'run', 'done', 'digest']);
  });

  it('excludes digest from the three status counts', () => {
    expect(countBrainTasks(ledger!.tasks)).toEqual({ 等长官: 3, 进行中: 2, 已完成: 2 });
  });

  it('parses MM-DD HH:mm deadlines with a nearby year', () => {
    const at = brainDeadlineTime('12-07 16:00', NOW);
    expect(new Date(at).getFullYear()).toBe(2026);
    expect(new Date(at).getMonth()).toBe(11);
    expect(new Date(at).getDate()).toBe(7);
    expect(brainDeadlineTime('回我', NOW)).toBe(0);
    expect(brainDeadlineTime(undefined, NOW)).toBe(0);
  });

  it('orders homepage needs-you rows: deadline first, nearest deadline on top', () => {
    const sorted = sortBrainNeedsYou(
      [
        { id: 'b', title: '晚点', status: '等长官', deadline: '12-09 12:00' },
        { id: 'c', title: '没有期限', status: '等长官' },
        { id: 'a', title: '快点', status: '等长官', deadline: '12-07 20:00' },
      ],
      NOW
    );
    expect(sorted.map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('brainLaneCounts is the single source for the three surfaces', () => {
  it('returns the needs-you and running batches, digest excluded', () => {
    vi.setSystemTime(NOW_MS);
    const counts = brainLaneCounts(ledger, NOW_MS);
    expect(counts?.needsYou.map((t) => t.id)).toEqual(['ask-1', 'ask-2', 'result-1']);
    expect(counts?.running.map((t) => t.id)).toEqual(['run-1', 'run-2']);
    vi.useRealTimers();
  });

  it('falls back to null without a ledger, without tasks, or when stale', () => {
    expect(brainLaneCounts(null, NOW_MS)).toBeNull();
    expect(brainLaneCounts(parseBrainTasks({ updatedAt: new Date(NOW_MS).toISOString(), tasks: [] }), NOW_MS)).toBeNull();
    const stale = parseBrainTasks({
      updatedAt: new Date(NOW_MS - 3 * 86_400_000).toISOString(),
      tasks: [{ id: 'x', title: '旧数据', status: '等长官' }],
    });
    expect(brainLaneCounts(stale, NOW_MS)).toBeNull();
  });
});

describe('home glance with a brain lane', () => {
  it('counts only brain needs-you and running, lists every row, deadline first with product', () => {
    const glance = buildHomeGlance({
      brain: brainLaneCounts(ledger, NOW_MS),
      cards: oldCards.map((wf) => ({
        tone: wf.tone ?? 'off',
        title: wf.title ?? '',
        updatedAtMs: (wf.updatedAt ?? 0) * 1000,
      })),
      nowMs: NOW_MS,
    });
    expect(glance.kind).toBe('rows');
    if (glance.kind !== 'rows') return;
    expect(glance.rows.map((row) => [row.id, row.count])).toEqual([
      ['decide', 3],
      ['run', 2],
      ['miss', 0],
    ]);
    expect(glance.needsYouItems.map((item) => item.id)).toEqual(['ask-1', 'ask-2', 'result-1']);
    expect(glance.needsYouItems[0]).toMatchObject({
      deadline: '12-07 16:00',
      note: '他只在手机上看，回是或否就行',
      product: '/scratch/report.html',
    });
  });

  it('keeps old-card mixing when the lane is empty (no ledger)', () => {
    const glance = buildHomeGlance({
      brain: null,
      cards: oldCards.map((wf) => ({
        tone: wf.tone ?? 'off',
        title: wf.title ?? '',
        updatedAtMs: (wf.updatedAt ?? 0) * 1000,
      })),
      nowMs: NOW_MS,
    });
    expect(glance.kind).toBe('rows');
    if (glance.kind !== 'rows') return;
    expect(glance.rows.map((row) => [row.id, row.count])).toEqual([
      ['decide', 5],
      ['run', 1],
      ['miss', 0],
    ]);
    expect(glance.needsYouItems).toEqual([]);
  });

  it('stops saying “nothing needs you” on the radar line while decisions are listed', async () => {
    const view = mount(
      <RadarHomeList
        cards={[]}
        now={NOW_MS}
        sync={NOW_MS}
        needsYouCount={3}
        onOpen={() => {}}
        onHandToBrain={() => {}}
 />
    );
    await view.render();
    expect(view.host.textContent).toBe('雷达在正常盯 · 最近同步 12:09');
    expect(view.host.textContent).not.toContain('没有要你看的');
    await view.unmount();
  });
});

describe('brain lane on the supervisor board', () => {
  it('renders digest last with its own badge, and shows deadline and product on the card', async () => {
    const view = mount(
      <BrainLaneContent data={ledger!} now={NOW} variant="board" />
    );
    await view.render();
    const list = view.host.querySelector('[data-brain-lane-list]')!;
    expect(list.className).toContain('flex-col');
    expect(list.className).not.toContain('sm:flex-row');
    expect(view.host.textContent).toContain('每晚汇总');
    expect(view.host.textContent).toContain('期限 12-07 16:00');
    expect(view.host.textContent).toContain('成品在哪：/scratch/report.html');
    expect(view.host.textContent).toContain('3 等长官');
    expect(view.host.textContent).toContain('2 进行中');
    const order = [...view.host.querySelectorAll('[data-brain-task]')].map(
      (node) => node.getAttribute('data-brain-task')
    );
    expect(order).toEqual(['ask-1', 'ask-2', 'result-1', 'run-1', 'run-2', 'digest-1']);
    await view.unmount();
  });

  it('still renders an old-style card without the new fields', async () => {
    const view = mount(
      <BrainTaskCard task={{ id: 'old', title: '旧台账行', status: '等长官' }} now={NOW} />
    );
    await view.render();
    expect(view.host.textContent).toContain('旧台账行');
    expect(view.host.textContent).toContain('等长官');
    expect(view.host.querySelector('[data-brain-deadline]')).toBeNull();
    await view.unmount();
  });
});

describe('supervisor board summary counts', () => {
  it('uses brain-lane counts when present, old-card counts otherwise', async () => {
    const groups = [
      {
        project: 'verify',
        flat: oldCards.map((wf, index) => ({
          card: wf.card,
          main: { wf, session: { id: `wf-card-${index}`, isArchived: false } },
          others: [],
          running: wf.status === 'running',
          updatedAt: wf.updatedAt ?? 0,
          sessionIds: [`wf-card-${index}`],
          children: [],
          owner: 'verify PM',
          tone: wf.tone ?? 'off',
        })),
        latest: NOW_MS / 1000,
      },
    ];
    const withBrain = mount(
      <JiangongBoardSummary
        groups={groups}
        attention={new Set(oldCards.filter((wf) => wf.tone === 'wait').map((wf) => wf.card))}
        counts={{ attention: 3, running: 2 }}
        now={NOW}
        onProject={() => {}}
        onAttention={() => {}}
        onSession={() => {}}
      />
    );
    await withBrain.render();
    const overview = withBrain.host.querySelector('[data-jg-overview]')!;
    expect([...overview.querySelectorAll('strong')].map((n) => n.textContent)).toEqual([
      '3',
      '2',
      '0',
      '0',
    ]);
    await withBrain.unmount();

    const fallback = mount(
      <JiangongBoardSummary
        groups={groups}
        attention={new Set(oldCards.filter((wf) => wf.tone === 'wait').map((wf) => wf.card))}
        counts={null}
        now={NOW}
        onProject={() => {}}
        onAttention={() => {}}
        onSession={() => {}}
      />
    );
    await fallback.render();
    const fallbackOverview = fallback.host.querySelector('[data-jg-overview]')!;
    expect([...fallbackOverview.querySelectorAll('strong')].map((n) => n.textContent)).toEqual([
      '5',
      '1',
      '0',
      '0',
    ]);
    await fallback.unmount();
  });
});

describe('sidebar brain sections', () => {
  it('renders every needs-you row and opens the main brain when the task has no session', async () => {
    const opened: string[] = [];
    const view = mount(
      <SidebarBrainTaskSection
        label="要你处理"
        group="attention"
        tasks={brainLaneCounts(ledger, NOW_MS)!.needsYou}
        hasSession={() => false}
        onOpenSession={() => {}}
        onOpenMainBrain={() => opened.push('main-brain')}
        isMobile
      />
    );
    await view.render();
    expect(view.host.querySelectorAll('[data-sidebar-brain-task]')).toHaveLength(3);
    expect(view.host.textContent).toContain('今晚的发布窗口要不要等张老师');
    expect(view.host.textContent).toContain('期限 12-07 16:00');
    await act(async () => {
      view.host.querySelector<HTMLButtonElement>('[data-sidebar-brain-task="ask-1"]')!.click();
    });
    expect(opened).toEqual(['main-brain']);
    await view.unmount();
  });

  it('opens the worker session when sessionId resolves, and lists running rows too', async () => {
    const opened: string[] = [];
    const view = mount(
      <SidebarBrainTaskSection
        label="在跑"
        group="running"
        tasks={brainLaneCounts(ledger, NOW_MS)!.running}
        hasSession={(id) => id === 'session-run-1'}
        onOpenSession={(id) => opened.push(id)}
        onOpenMainBrain={() => opened.push('main-brain')}
        isMobile
      />
    );
    await view.render();
    expect(view.host.querySelectorAll('[data-sidebar-brain-task]')).toHaveLength(2);
    await act(async () => {
      view.host.querySelector<HTMLButtonElement>('[data-sidebar-brain-task="run-1"]')!.click();
    });
    await act(async () => {
      view.host.querySelector<HTMLButtonElement>('[data-sidebar-brain-task="run-2"]')!.click();
    });
    expect(opened).toEqual(['session-run-1', 'main-brain']);
    await view.unmount();
  });
});

describe('jiangong view end to end', () => {
  const platform = createLocalPlatformProvider({
    session: createStaticStore({ status: 'unauthenticated' }),
    workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
  });
  const authClient = createLodyAuthClient();
  let container: HTMLDivElement | undefined;
  let root: ReturnType<typeof createRoot> | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function renderJiangong(view: 'desktop' | 'mobile', withBrain: boolean) {
    vi.setSystemTime(NOW_MS);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
    const store = createStore();
    const machine: MachineMeta = {
      id: 'fixture-machine' as MachineMeta['id'],
      name: 'Fixture',
      cliVersion: '0.0.1',
      os: 'darwin',
      sessions: [],
      wfBoard: { cards: oldCards, holds: [] },
      ...(withBrain ? { brainTasks: ledger } : {}),
    } as MachineMeta;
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

  function overviewCounts(): string[] {
    const overview = container!.querySelector('[data-jg-overview]')!;
    return [...overview.querySelectorAll('strong')].map((node) => node.textContent);
  }

  it.each(['desktop', 'mobile'] as const)('shows brain counts on %s, old cards stay in project rows', async (view) => {
    await renderJiangong(view, true);
    await openJiangongBrainTab(container!);
    expect(overviewCounts()).toEqual(['3', '2', '0', '0']);
    expect(container!.querySelector('[data-brain-lane]')?.textContent).toContain('每晚汇总');
    // 旧卡还在项目行里。
    expect(container!.querySelector('[data-jg-project="verify"]')?.textContent).toContain('旧流程待处理');
  });

  it('falls back to old-card counts without the brain ledger', async () => {
    await renderJiangong('desktop', false);
    await openJiangongBrainTab(container!);
    expect(overviewCounts()).toEqual(['5', '1', '0', '0']);
    expect(container!.querySelector('[data-brain-lane]')).toBeNull();
  });
});
