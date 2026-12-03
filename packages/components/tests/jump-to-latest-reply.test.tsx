/**
 * @vitest-environment jsdom
 */
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LatestReplyJumpButton } from '../src/components/ai-gui/view';
import {
  isLatestReplyGenerating,
  jumpToLatestReplyLabel,
  latestReplyJumpPresentation,
  parkFinishedReply,
  replyStartScrollOptions,
  requestLatestReplyJump,
  shouldShowJumpToLatestReply,
  type LatestReplyRow,
  type LatestReplyViewport,
} from '../src/hooks/use-sticky-scroll';

const rows: LatestReplyRow[] = [
  { type: 'standard', messageIndex: 0 },
  { type: 'assistant', messageIndex: 1 },
  { type: 'assistant', messageIndex: 1 },
  { type: 'assistant', messageIndex: 1 },
];

/** Reader is more than one viewport above a reply that starts further down. */
const hiddenReply: LatestReplyViewport = {
  scrollOffset: 0,
  scrollSize: 5000,
  viewportSize: 800,
  replyStart: 3000,
  replyEnd: 4800,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
});

describe('jump to latest reply', () => {
  it('shows only when the reader is more than one screen away and the reply is outside', () => {
    expect(shouldShowJumpToLatestReply(hiddenReply)).toBe(true);

    expect(
      shouldShowJumpToLatestReply({
        ...hiddenReply,
        scrollOffset: 3600,
      })
    ).toBe(false);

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

  it('uses the generating label while the latest reply is still being written', () => {
    expect(jumpToLatestReplyLabel(false)).toBe('↓ 最新答复');
    expect(
      jumpToLatestReplyLabel(
        isLatestReplyGenerating({ assistantFinished: false, agentActivity: false })
      )
    ).toBe('↓ 正在回答');
    expect(
      jumpToLatestReplyLabel(
        isLatestReplyGenerating({ assistantFinished: true, agentActivity: true })
      )
    ).toBe('↓ 正在回答');
    expect(
      latestReplyJumpPresentation({
        showScrollToLatest: true,
        frame: hiddenReply,
        generating: true,
      }).label
    ).toBe('↓ 正在回答');
  });

  it('scrolls a click to the first line of the latest reply and then hides', () => {
    const scrolled: { index: number; align: string } = { index: -1, align: '' };

    function Harness() {
      const [frame, setFrame] = useState(hiddenReply);
      const presentation = latestReplyJumpPresentation({
        showScrollToLatest: true,
        frame,
        generating: false,
      });
      if (!presentation.visible) return null;
      return (
        <LatestReplyJumpButton
          label={presentation.label}
          onJump={() => {
            requestLatestReplyJump({
              rows,
              releaseFollow: () => {},
              scrollToReplyStart: (rowIndex) => {
                const options = replyStartScrollOptions(0);
                scrolled.index = rowIndex;
                scrolled.align = options.align;
                setFrame({ ...frame, scrollOffset: frame.replyStart });
              },
            });
          }}
        />
      );
    }

    render(<Harness />);
    const button = document.querySelector('[data-jump-to-latest-reply]');
    expect(button?.textContent).toBe('↓ 最新答复');
    expect((button as HTMLButtonElement).style.minHeight).toBe('44px');
    expect((button as HTMLButtonElement).style.minWidth).toBe('44px');

    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(scrolled.index).toBe(1);
    expect(scrolled.index).not.toBe(rows.length - 1);
    expect(scrolled.align).toBe('start');
    expect(replyStartScrollOptions(6)).toEqual({ align: 'start', offset: 6 });
    expect(document.querySelector('[data-jump-to-latest-reply]')).toBeNull();
  });

  it('does not move the viewport when the reader is scrolling by hand', () => {
    const scrollToReplyStart = vi.fn();
    parkFinishedReply({
      userOwnsScroll: true,
      replyJustFinished: true,
      replyHeight: 2000,
      viewportHeight: 800,
      scrollToReplyStart,
    });
    expect(scrollToReplyStart).not.toHaveBeenCalled();

    parkFinishedReply({
      userOwnsScroll: false,
      replyJustFinished: true,
      replyHeight: 2000,
      viewportHeight: 800,
      scrollToReplyStart,
    });
    expect(scrollToReplyStart).toHaveBeenCalledTimes(1);

    parkFinishedReply({
      userOwnsScroll: false,
      replyJustFinished: true,
      replyHeight: 400,
      viewportHeight: 800,
      scrollToReplyStart,
    });
    expect(scrollToReplyStart).toHaveBeenCalledTimes(1);
  });
});
