// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { buildHomeGlance, MobileHomeFeed } from '../src/components/mobile/mobile-home-glance';
import { RadarHomeList } from '../src/components/mobile/mobile-radar-list';
import { pickRadarHome } from '../src/components/mobile/mobile-radar-cards';
import type { RadarHomeCard } from '../src/components/mobile/mobile-radar-cards';

const NOW = Date.parse('2026-12-03T12:05:00.000Z');
const HOUR = 60 * 60 * 1000;

function mount(node: React.ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    async render() {
      await act(async () => {
        root.render(node);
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
  const glance = buildHomeGlance({
    brainTasks: [
      {
        id: 'b1',
        title: '需要你拍板的发布日期和范围说明啊还有',
        status: '等长官',
        updatedAt: '2026-12-03T12:00:00.000Z',
      },
      { id: 'b2', title: '另一件要定', status: '等长官', updatedAt: '2026-12-03T10:00:00.000Z' },
      { id: 'b3', title: '首页空态', status: '进行中', updatedAt: '2026-12-03T11:00:00.000Z' },
      { id: 'b4', title: '已经做完', status: '已完成' },
    ],
    cards: [
      { tone: 'run', title: '跑验收', updatedAtMs: Date.parse('2026-12-03T09:00:00.000Z') },
      { tone: 'wait', title: '等你选机器', updatedAtMs: Date.parse('2026-12-03T08:00:00.000Z') },
      { tone: 'bad', title: '登录回归没过', updatedAtMs: Date.parse('2026-12-03T07:00:00.000Z') },
      { tone: 'warn', title: '截图没验全', updatedAtMs: Date.parse('2026-12-03T11:30:00.000Z') },
      { tone: 'ok', title: '已经通过', updatedAtMs: Date.parse('2026-12-03T12:04:00.000Z') },
    ],
  });

  it('counts decisions, running work, and failed or unverified cards, and opens jiangong', async () => {
    expect(glance.kind).toBe('rows');
    if (glance.kind !== 'rows') return;
    expect(glance.rows.map((row) => row.label)).toEqual(['要你定 3', '在跑 2', '没过 / 没验全 2']);
    expect(glance.rows[0].title).toBe('需要你拍板的发布日期和范围说明啊');
    expect(glance.rows[0].title).toHaveLength(16);
    expect(glance.rows[1].title).toBe('首页空态');
    expect(glance.rows[2].title).toBe('登录回归没过');

    let opened = 0;
    const view = mount(
      <MobileHomeFeed
        cards={[]}
        now={NOW}
        sync={NOW}
        glance={glance}
        onOpenCard={() => {}}
        onHandToBrain={() => {}}
        onOpenGlance={() => {
          opened += 1;
        }}
      />
    );
    await view.render();
    for (const id of ['decide', 'run', 'miss']) {
      await act(async () => {
        view.host.querySelector<HTMLButtonElement>(`[data-home-glance-row="${id}"]`)!.click();
      });
    }
    expect(opened).toBe(3);
    await view.unmount();
  });

  it('uses one line when nothing needs the commander', async () => {
    const clear = buildHomeGlance({
      brainTasks: [{ id: 'done', title: '已经做完', status: '已完成' }],
      cards: [{ tone: 'ok', title: '通过了', updatedAtMs: NOW }],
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
    expect(view.host.textContent).toContain('请看这条结论');
    expect(view.host.textContent).not.toContain('没更新了');
    const card = view.host.querySelector('[data-radar-card="lead"]')!;
    const glanceNode = view.host.querySelector('[data-home-glance]')!;
    expect(card.compareDocumentPosition(glanceNode) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    await view.unmount();
  });
});
