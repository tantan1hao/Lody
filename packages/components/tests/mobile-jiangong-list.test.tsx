// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
        updatedAt: Math.floor((NOW - 10 * DAY) / 1000),
      }),
    ]);

    expect(chip(view, 'all').getAttribute('aria-pressed')).toBe('true');
    expect(titles(view)).toEqual(['六天内', '正好七天']);
    const older = [...view.querySelectorAll('button')].find((button) =>
      button.textContent?.replace(/\s+/g, ' ').includes('更早的 2 张')
    );
    expect(older).toBeTruthy();
    expect(older?.className).toContain('min-h-11');

    await act(async () => {
      older?.click();
    });
    expect(titles(view)).toEqual(['六天内', '正好七天', '八天前', '十天前']);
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
