/**
 * @vitest-environment jsdom
 */
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionHistoryParsed, SessionId } from '@lody/shared';
import { SessionChatStreamView, type ChatStreamItem } from '../src/components/ai-gui/view';
import { initI18n } from '../src/i18n';
import { clearAllScrollPositions } from '../src/hooks/use-scroll-position-cache';
import {
  latestReplyJumpPresentation,
  shouldShowJumpToLatestReply,
  type LatestReplyViewport,
} from '../src/hooks/use-sticky-scroll';

const VIEWPORT_H = 844;
const VIEWPORT_W = 390;
const HEADER_H = 73;
const CONTENT_PAD = 96;
const LINE_H = 22;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hiddenReply: LatestReplyViewport = {
  scrollOffset: 0,
  scrollSize: 5000,
  viewportSize: 800,
  replyStart: 3000,
  replyEnd: 4800,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const scrollTops = new WeakMap<HTMLElement, number>();
const restored: Array<() => void> = [];

function rect(top: number, height: number): DOMRect {
  const box = {
    x: 0,
    y: top,
    top,
    left: 0,
    right: VIEWPORT_W,
    bottom: top + height,
    width: VIEWPORT_W,
    height,
    toJSON() {
      return box;
    },
  };
  return box as DOMRect;
}

function measuredHeight(element: HTMLElement): number {
  if (element.hasAttribute('data-session-conversation')) return VIEWPORT_H;
  const text = element.textContent ?? '';
  if (text.includes('FILLER_BLOCK')) return 2000;
  if (text.includes('TALL_REPLY_BLOCK')) return 1800;
  if (text.includes('SHORT_REPLY')) return 80;
  return 36;
}

function installLayoutStubs(): void {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        const height = measuredHeight(target as HTMLElement);
        this.callback(
          [
            {
              target,
              contentRect: rect(0, height),
            } as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver
        );
      }
      unobserve() {}
      disconnect() {}
    }
  );
  window.matchMedia = (query: string) =>
    ({
      matches: query.includes('max-width'),
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() {
        return false;
      },
    }) as MediaQueryList;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: VIEWPORT_W });

  const define = (
    key: 'clientHeight' | 'scrollHeight' | 'offsetHeight',
    read: (el: HTMLElement) => number
  ) => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute('data-session-conversation')) return read(this);
        return original?.get?.call(this) ?? 0;
      },
    });
    restored.push(() => {
      if (original) Object.defineProperty(HTMLElement.prototype, key, original);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
    });
  };
  define('clientHeight', () => VIEWPORT_H);
  define('offsetHeight', () => VIEWPORT_H);
  define('scrollHeight', (element) => {
    const inner = element.firstElementChild;
    return inner instanceof HTMLElement ? Number.parseFloat(inner.style.height) || 0 : 0;
  });

  const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-session-conversation')) return scrollTops.get(this) ?? 0;
      return scrollTop?.get?.call(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      if (!this.hasAttribute('data-session-conversation')) {
        scrollTop?.set?.call(this, value);
        return;
      }
      const max = Math.max(0, this.scrollHeight - this.clientHeight);
      const next = Math.min(max, Math.max(0, value));
      const previous = scrollTops.get(this) ?? 0;
      scrollTops.set(this, next);
      if (next !== previous) this.dispatchEvent(new Event('scroll'));
    },
  });
  restored.push(() => {
    if (scrollTop) Object.defineProperty(Element.prototype, 'scrollTop', scrollTop);
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollTop;
  });

  const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement;
    },
  });
  restored.push(() => {
    if (offsetParent) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetParent;
  });

  const bounding = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.hasAttribute('data-outline-overlay')) return rect(0, VIEWPORT_H);
    if (this.hasAttribute('data-conversation-header')) return rect(0, HEADER_H);
    if (this.hasAttribute('data-session-conversation')) return rect(0, VIEWPORT_H);
    const scroller = this.closest('[data-session-conversation]');
    if (!(scroller instanceof HTMLElement)) return rect(0, 0);
    const top = scroller.scrollTop;
    if (this === scroller.firstElementChild) {
      return rect(CONTENT_PAD - top, Number.parseFloat(this.style.height) || 0);
    }
    let item: HTMLElement | null = this;
    while (item && item !== scroller) {
      if (item.style.position === 'absolute') {
        const lineTop = CONTENT_PAD + (Number.parseFloat(item.style.top) || 0) - top;
        const height = this.hasAttribute('data-latest-reply-start') ? LINE_H : measuredHeight(item);
        return rect(lineTop, height);
      }
      item = item.parentElement;
    }
    return rect(CONTENT_PAD - top, 0);
  };
  restored.push(() => {
    HTMLElement.prototype.getBoundingClientRect = bounding;
  });
}

function message(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  finished: boolean
): ChatStreamItem {
  return {
    type: 'message',
    sessionId: 'jump-session' as SessionId,
    message: {
      id,
      role,
      timestamp: '2026-12-03T12:00:00.000Z',
      items: [{ type: 'text', text }],
      ...(finished ? { finished: true } : { finished: false }),
    } as SessionHistoryParsed,
  };
}

function renderMessageRow({
  message: row,
}: {
  message: SessionHistoryParsed;
  sessionId: SessionId;
}) {
  const text = row.items.find((item) => item.type === 'text');
  return <div data-user-row="">{text && text.type === 'text' ? text.text : ''}</div>;
}

function ConversationFrame({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ position: 'relative', width: VIEWPORT_W, height: VIEWPORT_H }}>
      <div
        data-outline-overlay=""
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: VIEWPORT_W,
          height: VIEWPORT_H,
          pointerEvents: 'none',
        }}
      />
      <div
        data-conversation-header=""
        style={{ position: 'absolute', top: 0, left: 0, width: VIEWPORT_W, height: HEADER_H }}
      />
      {children}
    </div>
  );
}

function firstLineFrame() {
  const line = document.querySelector('[data-latest-reply-start]');
  const header = document.querySelector('[data-conversation-header]');
  if (!(line instanceof HTMLElement) || !(header instanceof HTMLElement)) {
    throw new Error('missing reply line or header');
  }
  return { line: line.getBoundingClientRect(), header: header.getBoundingClientRect() };
}

function expectFirstLineFullyVisible() {
  const { line, header } = firstLineFrame();
  const viewportBottom = header.top + VIEWPORT_H;
  expect(line.height).toBeGreaterThan(0);
  expect(line.top).toBeGreaterThanOrEqual(header.bottom - 2);
  expect(line.top).toBeLessThan(header.bottom + 2);
  expect(line.bottom).toBeLessThanOrEqual(viewportBottom);
}

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  installLayoutStubs();
  clearAllScrollPositions();
  await initI18n('en');
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
  while (restored.length > 0) restored.pop()?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  await settle();
}

describe('jump to latest reply', () => {
  it('shows only when the reader is more than one screen away and the reply is outside', () => {
    expect(shouldShowJumpToLatestReply(hiddenReply)).toBe(true);
    expect(shouldShowJumpToLatestReply({ ...hiddenReply, scrollOffset: 3600 })).toBe(false);
    expect(
      shouldShowJumpToLatestReply({
        ...hiddenReply,
        scrollOffset: 2500,
        scrollSize: 10000,
        replyStart: 2000,
        replyEnd: 4000,
      })
    ).toBe(false);
    expect(shouldShowJumpToLatestReply({ ...hiddenReply, viewportSize: 0 })).toBe(false);
    expect(
      latestReplyJumpPresentation({
        showScrollToLatest: false,
        frame: hiddenReply,
        generating: false,
      }).visible
    ).toBe(false);
  });

  it('shows the generating and finished labels on the production button', async () => {
    function Host() {
      const [phase, setPhase] = useState<'idle' | 'writing' | 'done'>('idle');
      const items =
        phase === 'idle'
          ? [message('short', 'assistant', 'SHORT_REPLY', true)]
          : [
              message('filler', 'user', 'FILLER_BLOCK', true),
              message('short', 'assistant', 'SHORT_REPLY', true),
              message('live', 'assistant', 'TALL_REPLY_BLOCK', phase === 'done'),
            ];
      return (
        <ConversationFrame>
          <button type="button" data-show-writing="" onClick={() => setPhase('writing')}>
            writing
          </button>
          <button type="button" data-show-done="" onClick={() => setPhase('done')}>
            done
          </button>
          <SessionChatStreamView
            sessionId={'jump-label' as SessionId}
            items={items}
            renderMessageRow={renderMessageRow}
          />
        </ConversationFrame>
      );
    }

    await mount(<Host />);
    const scroller = document.querySelector('[data-session-conversation]');
    if (!(scroller instanceof HTMLElement)) throw new Error('missing scroller');
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-show-writing]')?.click();
    });
    await settle();
    expect(document.querySelector('[data-jump-to-latest-reply]')?.textContent).toContain(
      '正在回答'
    );

    await act(async () => {
      scroller.dispatchEvent(new Event('touchstart', { bubbles: true }));
      document.querySelector<HTMLButtonElement>('[data-show-done]')?.click();
    });
    await settle();
    const finished = document.querySelector('[data-jump-to-latest-reply]');
    expect(finished?.textContent).toContain('最新答复');
    expect(finished?.textContent).not.toContain('正在回答');
  });

  it('clicking the button places the reply first line under the real header', async () => {
    function Host() {
      const [away, setAway] = useState(false);
      return (
        <ConversationFrame>
          <button type="button" onClick={() => setAway(true)}>
            grow
          </button>
          <SessionChatStreamView
            sessionId={'jump-click' as SessionId}
            items={
              away
                ? [
                    message('filler', 'user', 'FILLER_BLOCK', true),
                    message('short', 'assistant', 'SHORT_REPLY', true),
                    message('tall', 'assistant', 'TALL_REPLY_BLOCK', true),
                  ]
                : [message('short', 'assistant', 'SHORT_REPLY', true)]
            }
            renderMessageRow={renderMessageRow}
          />
        </ConversationFrame>
      );
    }

    await mount(<Host />);
    const scroller = document.querySelector('[data-session-conversation]');
    if (!(scroller instanceof HTMLElement)) throw new Error('missing scroller');
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    });
    await act(async () => {
      document.querySelector('button')?.click();
    });
    await settle();

    const jump = document.querySelector('[data-jump-to-latest-reply]');
    expect(jump?.textContent).toContain('最新答复');
    expect((jump as HTMLButtonElement).style.minHeight).toBe('44px');

    await act(async () => {
      (jump as HTMLButtonElement).click();
    });
    await settle();

    expectFirstLineFullyVisible();
    expect(document.querySelector('[data-jump-to-latest-reply]')).toBeNull();
  });

  it('parks a finished tall reply on its first line unless a touch gesture owns the scroll', async () => {
    function Host() {
      const [finished, setFinished] = useState(false);
      return (
        <ConversationFrame>
          <button type="button" data-finish-reply="" onClick={() => setFinished(true)}>
            finish
          </button>
          <SessionChatStreamView
            sessionId={'jump-park' as SessionId}
            items={[message('streaming', 'assistant', 'TALL_REPLY_BLOCK', finished)]}
            renderMessageRow={renderMessageRow}
          />
        </ConversationFrame>
      );
    }

    await mount(<Host />);
    const before = firstLineFrame();
    expect(before.line.bottom).toBeLessThanOrEqual(before.header.bottom);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-finish-reply]')?.click();
    });
    await settle();
    expectFirstLineFullyVisible();
  });

  it('a touch on the conversation keeps a just-finished tall reply from jumping', async () => {
    function Host() {
      const [finished, setFinished] = useState(false);
      return (
        <ConversationFrame>
          <button type="button" data-finish-reply="" onClick={() => setFinished(true)}>
            finish
          </button>
          <SessionChatStreamView
            sessionId={'jump-gesture' as SessionId}
            items={[message('streaming', 'assistant', 'TALL_REPLY_BLOCK', finished)]}
            renderMessageRow={renderMessageRow}
          />
        </ConversationFrame>
      );
    }

    await mount(<Host />);
    const scroller = document.querySelector('[data-session-conversation]');
    if (!(scroller instanceof HTMLElement)) throw new Error('missing scroller');
    const parkedAway = firstLineFrame();
    expect(parkedAway.line.bottom).toBeLessThanOrEqual(parkedAway.header.bottom);

    await act(async () => {
      scroller.dispatchEvent(new Event('touchstart', { bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-finish-reply]')?.click();
    });
    await settle();

    const after = firstLineFrame();
    expect(after.line.bottom).toBeLessThanOrEqual(after.header.bottom);
  });
});
