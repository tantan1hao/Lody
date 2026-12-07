// @vitest-environment jsdom
import { createInstance } from 'i18next';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import zhCN from '../../../../../../locales/zh_CN.json';
import { RadarHomeList } from '../mobile-radar-list';
import {
  RADAR_CARDS_LIMIT,
  type RadarHomeCard,
  parseRadarCards,
  pickRadarCards,
  radarBrainSentence,
  radarClock,
} from '../mobile-radar-cards';
import { mobileGreeting, mobileLinkHint, shanghaiHour } from '../mobile-patch-1202';

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-02T11:00:00.000Z');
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

function card(over: Partial<RadarHomeCard> = {}): RadarHomeCard {
  return {
    id: 'a',
    action: '请看一下并决定要不要处理',
    who: '黑子健',
    where: '项目群',
    sourceKind: 'group',
    sentAt: NOW / 1000 - 60,
    lane: 'now',
    ...over,
  };
}

describe('shanghai greeting', () => {
  it('reads the hour in Asia/Shanghai and keeps a single line', () => {
    expect(shanghaiHour(new Date('2026-12-02T11:00:00.000Z'))).toBe(19);
    expect(mobileGreeting(shanghaiHour(new Date('2026-12-02T11:00:00.000Z')))).toEqual({
      title: '晚上好',
    });
    expect(shanghaiHour(new Date('2026-12-01T23:00:00.000Z'))).toBe(7);
    expect(mobileGreeting(7)).toEqual({ title: '早上好' });
    expect(mobileGreeting(19)).not.toHaveProperty('subtitle');
  });
});

describe('mobile link hint', () => {
  it('stays hidden while connected or still connecting, and shows a short line only when down', () => {
    expect(mobileLinkHint('online')).toBeNull();
    expect(mobileLinkHint('loading')).toBeNull();
    expect(mobileLinkHint('offline')).toBe('已离线');
    expect(mobileLinkHint('reconnecting')).toBe('正在重连…');
  });

  it('uses the connection banner translations in the inline hint', () => {
    const labels = { offline: 'Offline', reconnecting: 'Reconnecting…' };
    expect(mobileLinkHint('offline', labels)).toBe('Offline');
    expect(mobileLinkHint('reconnecting', labels)).toBe('Reconnecting…');
  });
});

describe('radar home feed', () => {
  it('keeps immediate pushes and digest rows from the last 24 hours, newest first, at most six', () => {
    const cards = [
      card({ id: 'old', sentAt: (NOW - 25 * HOUR) / 1000 }),
      card({ id: 'digest', lane: 'digest', action: '汇总里的一条', sentAt: NOW / 1000 - 10 }),
      card({ id: 'fresh', sentAt: NOW / 1000 - 5, url: 'https://example.com/doc?x=1#y' }),
      ...Array.from({ length: 8 }, (_, index) =>
        card({ id: `n-${index}`, sentAt: NOW / 1000 - 100 - index })
      ),
    ];
    const board = parseRadarCards({ at: NOW, cards }, NOW);
    expect(board?.cards).toHaveLength(RADAR_CARDS_LIMIT);
    expect(RADAR_CARDS_LIMIT).toBe(6);
    expect(board?.cards.map((item) => item.id).slice(0, 2)).toEqual(['fresh', 'digest']);
    expect(board?.cards.some((item) => item.id === 'old')).toBe(false);
    expect(board?.cards[0].url).toBe('https://example.com/doc?x=1');
    expect(board?.cards.map((item) => item.lane)).toContain('digest');
  });

  it('drops malformed rows, unsafe links, and duplicate ids', () => {
    const board = parseRadarCards(
      {
        cards: [
          card({ id: 'ok' }),
          card({ id: '', action: '没有编号' }),
          card({ id: 'blank', action: '   ' }),
          card({ id: 'ok', action: '重复' }),
          card({ id: 'bad-url', url: 'javascript:alert(1)' }),
          { id: 'legacy', title: '旧标题', description: '旧结论', sentAt: NOW / 1000 - 30 },
        ],
      },
      NOW
    );
    expect(board?.cards.map((item) => item.id)).toEqual(['legacy', 'ok', 'bad-url']);
    expect(board?.cards.find((item) => item.id === 'bad-url')?.url).toBeUndefined();
    expect(board?.cards.find((item) => item.id === 'legacy')?.action).toBe('旧结论');
  });

  it('picks the newest machine copy', () => {
    const picked = pickRadarCards(
      [
        { id: 'a', radarCards: { at: 1, cards: [card({ id: 'stale', sentAt: NOW / 1000 - 20 })] } },
        {
          id: 'b',
          radarCards: JSON.stringify({
            at: 9,
            cards: [card({ id: 'fresh', sentAt: NOW / 1000 - 10 })],
          }),
        },
      ],
      NOW
    );
    expect(picked.map((item) => item.id)).toEqual(['fresh']);
  });
});

describe('radar home list', () => {
  it('renders a compact row with who, where, time, the ask, and a side action', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onOpen = vi.fn();
    const onHandToBrain = vi.fn();
    const item = card({
      id: 'row-1',
      who: '黑子健',
      where: '项目群',
      action: '今晚把发布日期定下来',
      sourceKind: 'group',
      sentAt: NOW / 1000 - 60,
    });
    await act(async () => {
      root.render(
        <RadarHomeList cards={[item]} now={NOW} onOpen={onOpen} onHandToBrain={onHandToBrain} />
      );
    });
    const row = host.querySelector('[data-radar-card="row-1"]')!;
    expect(row.querySelector('[data-mobile-card-icon]')?.getAttribute('data-source-kind')).toBe(
      'group'
    );
    expect(row.textContent).toContain('黑子健');
    expect(row.textContent).toContain('项目群');
    expect(row.textContent).toContain('今晚把发布日期定下来');
    expect(row.querySelector('[data-mobile-card-icon] svg')).not.toBeNull();
    expect(row.textContent).toContain('18:59');
    expect(row.textContent).not.toContain('去看');
    const open = row.querySelector<HTMLButtonElement>('[data-mobile-card-action="open"]')!;
    const brain = row.querySelector<HTMLButtonElement>('[data-mobile-card-action="brain"]')!;
    expect(brain.getAttribute('aria-label')).toBe('交给主脑');
    expect(open.className).not.toContain('w-full');
    await act(async () => {
      open.click();
    });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'row-1' }));
    expect(onHandToBrain).not.toHaveBeenCalled();
    await act(async () => {
      brain.click();
    });
    expect(onHandToBrain).toHaveBeenCalledWith(radarBrainSentence(item));
    expect(onOpen).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    host.remove();
  });

  it('shows Shanghai time, a count, and keeps the day when the clock is unknown', async () => {
    const now = Date.parse('2026-12-03T01:30:00.000Z');
    expect(radarClock(Date.parse('2026-12-03T01:15:00.000Z') / 1000, now)).toBe('09:15');
    expect(radarClock(Date.parse('2026-12-02T14:51:00.000Z') / 1000, now)).toBe('昨天 22:51');
    expect(radarClock(Date.parse('2026-12-01T00:05:00.000Z') / 1000, now)).toBe('12-01 08:05');
    expect(radarClock(Date.parse('2026-12-02T04:00:00.000Z') / 1000, now, false)).toBe('昨天');
    expect(
      parseRadarCards(
        {
          cards: [
            card({
              id: 'folded',
              count: 2,
              timeKnown: false,
              sentAt: Date.parse('2026-12-02T14:51:00.000Z') / 1000,
            }),
          ],
        },
        now
      )?.cards[0]
    ).toMatchObject({ count: 2, timeKnown: false });

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <RadarHomeList
          cards={[
            card({
              id: 'folded',
              who: '对方乙',
              where: '私信',
              action: '问明天能不能对一下范围',
              sourceKind: 'dm',
              count: 2,
              sentAt: Date.parse('2026-12-02T14:51:00.000Z') / 1000,
            }),
          ]}
          now={now}
          onOpen={() => {}}
          onHandToBrain={() => {}}
        />
      );
    });
    const row = host.querySelector('[data-radar-card="folded"]')!;
    expect(row.querySelector('[data-source-kind="dm"] svg')).not.toBeNull();
    expect(row.textContent).toContain('对方乙 · 私信');
    expect(row.textContent).toContain('2 条');
    expect(row.textContent).toContain('昨天 22:51');
    expect(row.textContent).not.toContain('长官');
    await act(async () => root.unmount());
    host.remove();
  });

  it('says the radar has nothing new when the list is empty', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <RadarHomeList cards={[]} now={NOW} onOpen={() => {}} onHandToBrain={() => {}} />
        </I18nextProvider>
      );
    });
    expect(host.textContent).toContain('雷达还没连上，去监工看任务');
    expect(host.querySelectorAll('[data-radar-card]')).toHaveLength(0);
    await act(async () => root.unmount());
    host.remove();
  });
});
