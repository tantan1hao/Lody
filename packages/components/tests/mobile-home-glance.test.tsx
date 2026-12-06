// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { MachineMeta } from '@lody/shared';
import { createInstance } from 'i18next';
import { createStore, Provider } from 'jotai';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import zhCN from '../../../locales/zh_CN.json';
import { currentWorkspaceSlugAtom } from '../src/atoms';
import { lodyControlConnectionStateAtom, workspaceMetaReadyAtom } from '../src/atoms/control-connection';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { MobileHomeDashboard } from '../src/components/mobile/mobile-home-dashboard';
import { buildHomeGlance, MobileHomeFeed } from '../src/components/mobile/mobile-home-glance';
import { RadarHomeList } from '../src/components/mobile/mobile-radar-list';
import { pickRadarHome } from '../src/components/mobile/mobile-radar-cards';
import type { RadarHomeCard } from '../src/components/mobile/mobile-radar-cards';
import { createLodyAuthClient } from '../src/lib/auth';
import { LocalPlatformAuthProvider } from '../src/providers/local-platform-auth-provider';
import { Route as JiangongRoute } from '../src/routes/$workspaceName/_auth/jiangong';

const i18n = createInstance();

const NOW = Date.parse('2026-12-03T12:05:00.000Z');
const HOUR = 60 * 60 * 1000;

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

const radarCard: RadarHomeCard = {
  id: 'lead',
  action: '请看这条结论',
  who: '黑子健',
  where: '项目群',
  sourceKind: 'group',
  sentAt: NOW / 1000 - 60,
  lane: 'now',
};

describe('radar empty copy', () => {
  it('says the radar never connected when no board exists', async () => {
    expect(pickRadarHome([{ id: 'm' }], NOW)).toEqual({ cards: [], sync: 'never' });
    const view = mount(
      <RadarHomeList cards={[]} now={NOW} sync="never" onOpen={() => {}} onHandToBrain={() => {}} />
    );
    await view.render();
    expect(view.host.textContent).toContain('雷达还没连上，去监工看任务');
    expect(view.host.querySelector('[data-radar-sync="stale"]')).toBeNull();
    await view.unmount();
  });

  it('says the radar is watching, with the sync clock, when the last 24 hours are empty', async () => {
    expect(pickRadarHome([{ id: 'm', radarCards: { at: NOW, cards: [] } }], NOW).sync).toBe(NOW);
    const view = mount(
      <RadarHomeList cards={[]} now={NOW} sync={NOW} onOpen={() => {}} onHandToBrain={() => {}} />
    );
    await view.render();
    expect(view.host.textContent).toBe('雷达在正常盯，暂时没有要你看的 · 最近同步 20:05');
    expect(view.host.querySelector('[data-radar-sync="stale"]')).toBeNull();
    await view.unmount();
  });

  it('shows the sync clock, not the latest message time, when a poll finds nothing new', async () => {
    const home = pickRadarHome(
      [
        {
          id: 'm',
          radarCards: {
            at: NOW,
            cards: [
              {
                id: 'old',
                action: '三小时前的一条',
                who: '甲',
                where: '群',
                sourceKind: 'group',
                sentAt: (NOW - 30 * HOUR) / 1000,
                lane: 'now',
              },
            ],
          },
        },
      ],
      NOW
    );
    expect(home.cards).toEqual([]);
    expect(home.sync).toBe(NOW);
    const view = mount(
      <RadarHomeList
        cards={home.cards}
        now={NOW}
        sync={home.sync}
        onOpen={() => {}}
        onHandToBrain={() => {}}
      />
    );
    await view.render();
    expect(view.host.textContent).toBe('雷达在正常盯，暂时没有要你看的 · 最近同步 20:05');
    expect(view.host.textContent).not.toContain('没更新了');
    await view.unmount();
  });

  it('drops the clock when a board has no generation time', async () => {
    expect(pickRadarHome([{ id: 'm', radarCards: { cards: [] } }], NOW).sync).toBe('unknown');
    const view = mount(
      <RadarHomeList
        cards={[]}
        now={NOW}
        sync="unknown"
        onOpen={() => {}}
        onHandToBrain={() => {}}
      />
    );
    await view.render();
    expect(view.host.textContent).toBe('雷达在正常盯，暂时没有要你看的');
    expect(view.host.textContent).not.toContain('最近同步');
    await view.unmount();
  });

  it('warns once the last sync is more than two hours old', async () => {
    const quiet = mount(
      <RadarHomeList
        cards={[]}
        now={NOW}
        sync={NOW - 2 * HOUR}
        onOpen={() => {}}
        onHandToBrain={() => {}}
      />
    );
    await quiet.render();
    expect(quiet.host.textContent).toContain('最近同步 18:05');
    expect(quiet.host.querySelector('[data-radar-sync="stale"]')).toBeNull();
    await quiet.unmount();

    const stale = mount(
      <RadarHomeList
        cards={[]}
        now={NOW}
        sync={NOW - 3 * HOUR}
        onOpen={() => {}}
        onHandToBrain={() => {}}
      />
    );
    await stale.render();
    expect(stale.host.textContent).toBe('雷达 3 小时没更新了');
    expect(stale.host.querySelector('[data-radar-sync="stale"]')).not.toBeNull();
    await stale.unmount();
  });
});

describe('home glance', () => {
  const cards = [
    { tone: 'run', title: '跑验收', updatedAtMs: Date.parse('2026-12-03T09:00:00.000Z') },
    { tone: 'wait', title: '等你选机器', updatedAtMs: Date.parse('2026-12-03T08:00:00.000Z') },
    { tone: 'bad', title: '登录回归没过', updatedAtMs: Date.parse('2026-12-03T07:00:00.000Z') },
    { tone: 'warn', title: '截图没验全', updatedAtMs: Date.parse('2026-12-03T11:30:00.000Z') },
    { tone: 'ok', title: '已经通过', updatedAtMs: Date.parse('2026-12-03T12:04:00.000Z') },
  ];
  const glance = buildHomeGlance({
    brain: {
      needsYou: [
      {
        id: 'b1',
        title: '需要你拍板的发布日期和范围说明啊还有',
        status: '等长官',
        updatedAt: '2026-12-03T12:00:00.000Z',
        deadline: '12-03 16:00',
        note: '回 是 或 否',
        product: '/scratch/report.html',
      },
        { id: 'b2', title: '另一件要定', status: '等长官', updatedAt: '2026-12-03T10:00:00.000Z' },
      ],
      running: [
        { id: 'b3', title: '首页空态', status: '进行中', updatedAt: '2026-12-03T11:00:00.000Z' },
      ],
    },
    cards,
    nowMs: NOW,
  });

  it('counts only brain-lane decisions and running work, and lists every decision row by row', async () => {
    expect(glance.kind).toBe('rows');
    if (glance.kind !== 'rows') return;
    expect(glance.rows.map((row) => [row.id, row.count])).toEqual([
      ['decide', 2],
      ['run', 1],
      ['miss', 2],
    ]);
    expect(glance.rows[0].title).toBe('需要你拍板的发布日期和范围说明啊');
    expect(glance.rows[0].title).toHaveLength(16);
    expect(glance.rows[1].title).toBe('首页空态');
    expect(glance.rows[2].title).toBe('登录回归没过');

    const view = mount(
      <MobileHomeFeed
        cards={[]}
        now={NOW}
        sync={NOW}
        glance={glance}
        onOpenCard={() => {}}
        onHandToBrain={() => {}}
        onOpenGlance={() => {}}
      />
    );
    await view.render();
    expect(view.host.textContent).toContain('要你定 2');
    expect(view.host.textContent).toContain('在跑 1');
    expect(view.host.textContent).toContain('没过 / 没验全 2');
    expect(view.host.querySelectorAll('[data-needs-you-item]')).toHaveLength(2);
    const first = view.host.querySelector('[data-needs-you-item="b1"]');
    expect(first?.textContent).toContain('需要你拍板的发布日期和范围说明啊还有');
    expect(first?.textContent).toContain('期限 12-03 16:00');
    expect(first?.textContent).toContain('回 是 或 否');
    expect(first?.textContent).toContain('成品在哪：/scratch/report.html');
    expect(view.host.querySelector('[data-needs-you-item="b2"]')?.textContent).toContain(
      '另一件要定'
    );
    await view.unmount();
  });

  it('sorts deadline rows first and falls back to old-card mixing without a brain lane', () => {
    const sorted = buildHomeGlance({
      brain: {
        needsYou: [
          { id: 'later', title: '晚点的期限', status: '等长官', deadline: '12-08 18:00' },
          { id: 'none', title: '没有期限', status: '等长官' },
          { id: 'sooner', title: '早点到期', status: '等长官', deadline: '12-04 09:30' },
        ],
        running: [],
      },
      cards: [],
      nowMs: NOW,
    });
    expect(sorted.kind).toBe('rows');
    if (sorted.kind !== 'rows') return;
    expect(sorted.needsYouItems.map((item) => item.id)).toEqual(['sooner', 'later', 'none']);

    const fallback = buildHomeGlance({
      brain: null,
      cards,
      nowMs: NOW,
    });
    expect(fallback.kind).toBe('rows');
    if (fallback.kind !== 'rows') return;
    expect(fallback.rows.map((row) => [row.id, row.count, row.title])).toEqual([
      ['decide', 1, '等你选机器'],
      ['run', 1, '跑验收'],
      ['miss', 2, '登录回归没过'],
    ]);
    expect(fallback.needsYouItems).toEqual([]);
  });

  it('uses one line when nothing needs the commander', async () => {
    const clear = buildHomeGlance({
      brain: null,
      cards: [{ tone: 'ok', title: '通过了', updatedAtMs: NOW }],
      nowMs: NOW,
    });
    expect(clear).toEqual({ kind: 'clear' });
    const view = mount(
      <MobileHomeFeed
        cards={[]}
        now={NOW}
        sync="unknown"
        glance={clear}
        onOpenCard={() => {}}
        onHandToBrain={() => {}}
        onOpenGlance={() => {}}
      />
    );
    await view.render();
    expect(view.host.textContent).toContain('现在没有要你处理的事');
    expect(view.host.querySelectorAll('[data-home-glance-row]')).toHaveLength(0);
    await view.unmount();
  });

  it('keeps radar cards above the glance', async () => {
    const view = mount(
      <MobileHomeFeed
        cards={[radarCard]}
        now={NOW}
        sync={NOW - 3 * HOUR}
        glance={glance}
        onOpenCard={() => {}}
        onHandToBrain={() => {}}
        onOpenGlance={() => {}}
      />
    );
    await view.render();
    expect(view.host.textContent).toContain('要你定 2');
    expect(view.host.textContent).toContain('在跑 1');
    expect(view.host.textContent).toContain('没过 / 没验全 2');
    expect(view.host.textContent).toContain('请看这条结论');
    expect(view.host.textContent).not.toContain('没更新了');
    const card = view.host.querySelector('[data-radar-card="lead"]')!;
    const glanceNode = view.host.querySelector('[data-home-glance]')!;
    expect(card.compareDocumentPosition(glanceNode) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    await view.unmount();
  });

  it('counts one root once, and drops a family whose latest card passed or stopped', () => {
    const open = buildHomeGlance({
      brain: null,
      nowMs: NOW,
      cards: [
        { id: 'lody-1203-ux02', tone: 'bad', title: '首页还是空的', updatedAtMs: NOW - 5 * HOUR },
        {
          id: 'lody-1203-ux02-rv',
          of: 'lody-1203-ux02',
          tone: 'bad',
          title: '验收首页还是空的',
          updatedAtMs: NOW - 4 * HOUR,
        },
        {
          id: 'lody-1203-ux02-rv2',
          of: 'lody-1203-ux02',
          tone: 'bad',
          title: '复验首页还是空的',
          updatedAtMs: NOW - HOUR,
        },
      ],
    });
    expect(open.kind).toBe('rows');
    if (open.kind !== 'rows') return;
    expect(open.rows.map((row) => [row.id, row.count, row.title])).toEqual([
      ['decide', 0, ''],
      ['run', 0, ''],
      ['miss', 1, '复验首页还是空的'],
    ]);

    const passed = buildHomeGlance({
      brain: null,
      nowMs: NOW,
      cards: [
        { id: 'lody-1203-ux02', tone: 'bad', title: '首页还是空的', updatedAtMs: NOW - 5 * HOUR },
        {
          id: 'lody-1203-ux02-rv2',
          of: 'lody-1203-ux02',
          tone: 'ok',
          label: '验收通过',
          title: '首页验收通过',
          updatedAtMs: NOW - HOUR,
        },
        { id: 'wf-1203-p21', tone: 'bad', title: '旧失败', updatedAtMs: NOW - 3 * HOUR },
        {
          id: 'wf-1203-p21h',
          of: 'wf-1203-p21',
          tone: 'ok',
          label: '验收通过',
          title: '后续已经通过',
          updatedAtMs: NOW - 2 * HOUR,
        },
        { id: 'lody-1201-06', tone: 'bad', title: '早先没过', updatedAtMs: NOW - 4 * HOUR },
        {
          id: 'lody-1201-06c',
          of: 'lody-1201-06',
          tone: 'off',
          status: 'stopped',
          label: '已停',
          title: '后续已停',
          updatedAtMs: NOW - HOUR,
        },
      ],
    });
    expect(passed).toEqual({ kind: 'clear' });
  });

  it('counts a failed review as resolved when of links a later pass, including -rv-final', async () => {
    const glance = buildHomeGlance({
      brainTasks: [],
      nowMs: NOW,
      cards: [
        {
          id: 'lody-1203-ux02-rv',
          of: 'lody-1203-ux02',
          tone: 'bad',
          title: '验收没过',
          updatedAtMs: NOW - HOUR,
        },
        {
          id: 'lody-1203-ux02-rv-final',
          of: 'lody-1203-ux02',
          tone: 'ok',
          label: '通过',
          title: '终验通过',
          updatedAtMs: NOW - HOUR / 2,
        },
        { id: 'still-running', tone: 'run', title: '另有一件在跑', updatedAtMs: NOW },
      ],
    });
    expect(glance.kind).toBe('rows');
    if (glance.kind !== 'rows') return;
    expect(glance.rows.find((row) => row.id === 'miss')?.count).toBe(0);
    const view = mount(
      <MobileHomeFeed
        cards={[]}
        now={NOW}
        sync={NOW}
        glance={glance}
        onOpenCard={() => {}}
        onHandToBrain={() => {}}
        onOpenGlance={() => {}}
      />
    );
    await view.render();
    expect(view.host.textContent).toContain('没过 / 没验全 0');
    expect(view.host.textContent).not.toContain('没过 / 没验全 1');
    await view.unmount();
  });

  it('keeps a card that is waiting for a person, and drops a stale failure or a paused project', () => {
    const glance = buildHomeGlance({
      brain: null,
      nowMs: NOW,
      pausedProjects: ['心里'],
      cards: [
        {
          id: 'old-bad',
          tone: 'bad',
          title: '三天前没过',
          updatedAtMs: NOW - 72 * HOUR,
          project: 'wf',
        },
        {
          id: 'old-wait',
          tone: 'wait',
          title: '还等你选',
          updatedAtMs: NOW - 48 * HOUR,
          project: 'wf',
        },
        {
          id: 'held',
          tone: 'bad',
          title: '暂停项目里的失败',
          updatedAtMs: NOW - HOUR,
          project: '心里',
        },
        {
          id: 'held-wait',
          tone: 'wait',
          title: '暂停项目里等你',
          updatedAtMs: NOW - HOUR,
          project: '心里',
        },
      ],
    });
    expect(glance.kind).toBe('rows');
    if (glance.kind !== 'rows') return;
    expect(glance.rows.map((row) => [row.id, row.count, row.title])).toEqual([
      ['decide', 1, '还等你选'],
      ['run', 0, ''],
      ['miss', 0, ''],
    ]);
  });
});

describe('production home opens the supervisor route', () => {
  const platform = createLocalPlatformProvider({
    session: createStaticStore({ status: 'unauthenticated' }),
    workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
  });
  const authClient = createLodyAuthClient();

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads the production home and the real router, then each glance row opens jiangong', async () => {
    vi.setSystemTime(NOW);
    const history = createMemoryHistory({ initialEntries: ['/local'] });
    const rootRoute = createRootRoute();
    const workspaceRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '$workspaceName',
    });
    const jiangongRoute = JiangongRoute.update({
      id: '/jiangong',
      path: '/jiangong',
      getParentRoute: () => workspaceRoute,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([workspaceRoute.addChildren([jiangongRoute])]),
      history,
    });
    const store = createStore();
    store.set(currentWorkspaceSlugAtom, 'local');
    store.set(lodyControlConnectionStateAtom, 'online');
    store.set(workspaceMetaReadyAtom, true);
    store.set(machineMetaCacheAtom, {
      mac: {
        id: 'mac',
        name: 'macpro',
        cliVersion: '0.0.0',
        os: 'darwin',
        sessions: [],
        brainTasks: {
          tasks: [
            {
              id: 'decide',
              title: '要定的事',
              status: '等长官',
              updatedAt: new Date(NOW).toISOString(),
            },
            {
              id: 'run',
              title: '在跑的事',
              status: '进行中',
              updatedAt: new Date(NOW).toISOString(),
            },
          ],
        },
        wfBoard: {
          cards: [
            {
              card: 'miss',
              title: '没过的事',
              tone: 'bad',
              status: 'review_fail',
              updatedAt: NOW / 1000,
            },
          ],
        },
      } as MachineMeta,
    });
    const view = mount(
      <Provider store={store}>
        <PlatformContext.Provider value={platform}>
          <LocalPlatformAuthProvider authClient={authClient}>
            <RouterContextProvider router={router}>
              <MobileHomeDashboard onHandToBrain={() => {}} />
            </RouterContextProvider>
          </LocalPlatformAuthProvider>
        </PlatformContext.Provider>
      </Provider>
    );
    try {
      await view.render();
      expect(view.host.querySelectorAll('[data-home-glance-row]')).toHaveLength(3);
      for (const id of ['decide', 'run', 'miss'] as const) {
        await act(async () => {
          await router.navigate({ to: '/$workspaceName', params: { workspaceName: 'local' } });
        });
        expect(router.state.location.pathname).toBe('/local');
        await act(async () => {
          view.host.querySelector<HTMLButtonElement>(`[data-home-glance-row="${id}"]`)!.click();
        });
        expect(router.state.location.pathname).toBe('/local/jiangong');
        expect(router.state.location.search).toEqual({ glance: id });
      }
    } finally {
      await view.unmount();
    }
  });
});
