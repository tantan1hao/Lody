// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SessionIdSchema, type SessionMeta } from '@lody/shared';
import { MobileJiangongScreen } from '../mobile-jiangong-screen';
import {
  drawerSearchPlaceholder,
  mobileGreeting,
  mobileJiangongStatus,
  openMobileChatTab,
  shanghaiHour,
} from '../mobile-patch-1202';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../');

const session = (over: Partial<SessionMeta>): SessionMeta =>
  ({ id: 's', title: 'x', isArchived: false, lastMessageAt: 1, ...over }) as SessionMeta;

describe('mobile greeting by hour', () => {
  it('uses 早上好 from 5 until 11', () => {
    expect(mobileGreeting(5)).toMatchObject({ title: '早上好' });
    expect(mobileGreeting(10).title).toBe('早上好');
  });

  it('uses 中午好 from 11 until 13', () => {
    expect(mobileGreeting(11).title).toBe('中午好');
    expect(mobileGreeting(12).title).toBe('中午好');
  });

  it('uses 下午好 from 13 until 18', () => {
    expect(mobileGreeting(13).title).toBe('下午好');
    expect(mobileGreeting(17).title).toBe('下午好');
  });

  it('uses 晚上好 from 18 through 24 and from 0 until 5', () => {
    expect(mobileGreeting(18).title).toBe('晚上好');
    expect(mobileGreeting(23).title).toBe('晚上好');
    expect(mobileGreeting(0).title).toBe('晚上好');
    expect(mobileGreeting(4).title).toBe('晚上好');
  });

  it('keeps one line and follows Asia/Shanghai, not the device clock', () => {
    expect(mobileGreeting(19)).toEqual({ title: '晚上好' });
    expect(mobileGreeting(19)).not.toHaveProperty('subtitle');
    expect(shanghaiHour(new Date('2026-12-02T11:00:00.000Z'))).toBe(19);
    expect(mobileGreeting(shanghaiHour(new Date('2026-12-02T11:00:00.000Z'))).title).toBe('晚上好');
    expect(shanghaiHour(new Date('2026-12-01T23:00:00.000Z'))).toBe(7);
    expect(mobileGreeting(shanghaiHour(new Date('2026-12-01T23:00:00.000Z'))).title).toBe('早上好');
  });
});

describe('mobile drawer search placeholder', () => {
  it('shows 搜索会话 on the phone drawer', () => {
    expect(drawerSearchPlaceholder(true, 'Search chats')).toBe('搜索会话');
  });

  it('keeps the desktop placeholder', () => {
    expect(drawerSearchPlaceholder(false, 'Search chats')).toBe('Search chats');
  });
});

describe('mobile chat tab opens the pinned 主脑 session', () => {
  it('opens 主脑 instead of the conversation list', () => {
    const openSession = vi.fn();
    const showList = vi.fn();
    openMobileChatTab({
      sessions: [
        session({ id: SessionIdSchema.parse('pin'), isPinned: true, lastMessageAt: 99 }),
        session({ id: SessionIdSchema.parse('brain'), title: '主脑', lastMessageAt: 5 }),
      ],
      savedSessionId: null,
      openSession,
      showList,
    });
    expect(openSession).toHaveBeenCalledWith('brain');
    expect(showList).not.toHaveBeenCalled();
  });

  it('opens the saved 主脑 id when that session is still active', () => {
    const openSession = vi.fn();
    openMobileChatTab({
      sessions: [
        session({ id: SessionIdSchema.parse('saved'), title: '别的标题', lastMessageAt: 1 }),
        session({ id: SessionIdSchema.parse('named'), title: '主脑', lastMessageAt: 9 }),
      ],
      savedSessionId: 'saved',
      openSession,
      showList: vi.fn(),
    });
    expect(openSession).toHaveBeenCalledWith('saved');
  });

  it('falls back to the list only when no 主脑 or pinned session exists', () => {
    const openSession = vi.fn();
    const showList = vi.fn();
    openMobileChatTab({
      sessions: [session({ id: SessionIdSchema.parse('plain') })],
      savedSessionId: null,
      openSession,
      showList,
    });
    expect(openSession).not.toHaveBeenCalled();
    expect(showList).toHaveBeenCalledOnce();
  });
});

describe('mobile jiangong screen', () => {
  const cards = [
    {
      id: 'p1:c1',
      project: '心里',
      title: '修手机监工',
      status: mobileJiangongStatus('run'),
      sessionId: 'sess-1',
    },
  ];

  it('renders one full-width glass column with a 44px tap target and no horizontal scroller', () => {
    const html = renderToStaticMarkup(
      createElement(MobileJiangongScreen, {
        cards,
        onBack: () => {},
        onOpen: () => {},
      })
    );
    expect(html).toContain('overflow-x-hidden');
    expect(html).not.toContain('overflow-x-auto');
    expect(html).not.toContain('overflow-x-scroll');
    expect(html).toContain('mobile-glass-card');
    expect(html).toContain('w-full');
    expect(html).toContain('min-h-11');
    expect(html).toContain('修手机监工');
    expect(html).toContain('在跑');
    expect(html).toContain('aria-label="返回"');
  });

  it('goes back and opens a task from the card', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onBack = vi.fn();
    const onOpen = vi.fn();
    await act(async () => {
      root.render(createElement(MobileJiangongScreen, { cards, onBack, onOpen }));
    });
    host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')?.click();
    host.querySelector<HTMLButtonElement>('button[data-session-id="sess-1"]')?.click();
    expect(onBack).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledWith('sess-1');
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});

describe('web index.html cache note', () => {
  it('tells deploy to skip caching index.html and keep hashed assets long-cached', () => {
    const doc = readFileSync(resolve(repoRoot, 'SELF_HOSTING.md'), 'utf8');
    expect(doc).toContain('index.html');
    expect(doc).toContain('Cache-Control: no-cache');
    expect(doc).toContain('Cache-Control: public, max-age=31536000, immutable');
  });
});
