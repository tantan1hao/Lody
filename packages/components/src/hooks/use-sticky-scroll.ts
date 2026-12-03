import {
  type MutableRefObject,
  type RefCallback,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useStickToBottom } from 'use-stick-to-bottom';
import type { VirtualizerHandle } from 'virtua';
import type { SessionId } from '@lody/shared';
import { getScrollBottomPaddingOffset, scrollViewportToRealBottom } from './sticky-scroll-dom';
import { getScrollPosition, saveScrollPosition } from './use-scroll-position-cache';

export interface UseStickyScrollOptions {
  sessionId: SessionId;
  vlistRef: RefObject<VirtualizerHandle | null>;
  /** Total number of items in the list. Used as the scroll-to target index. */
  itemCount: number;
  onAtBottomChange?: (atBottom: boolean) => void;
  /**
   * Set by the session composer immediately before it changes its own height.
   * The next viewport height change consumes this one-shot flag without
   * pulling the reader back to the bottom.
   */
  skipNextViewportResizeAutoScrollRef?: MutableRefObject<boolean>;
  /**
   * When true, releases follow-output before a programmatic jump or expansion
   * can resize the list underneath it.
   */
  suppressAutoScrollRef?: RefObject<boolean>;
}

export interface UseStickyScrollResult {
  /** Attach directly to the scroll viewport that owns the Virtua virtualizer. */
  scrollRef: RefCallback<HTMLDivElement>;
  /**
   * The bound viewport, for consumers that need its geometry. Exposed so they
   * do not compose a second callback ref onto {@link scrollRef} to recover it —
   * that binding has one owner on purpose (see AGENTS.md), and a wrapper in
   * front of it re-attaches this hook's listeners whenever the wrapper's
   * identity changes.
   */
  scrollElement: HTMLDivElement | null;
  /** Whether the view is currently locked to the bottom. */
  isSticky: boolean;
  /** Force-scroll to bottom and re-enable sticky mode. */
  scrollToBottom: () => void;
  /** Whether the initial cached/end position has been applied to the virtualizer. */
  initialScrollRestored: boolean;
  /** Pass to Virtua's onScroll prop. */
  handleScroll: (offset: number) => void;
  /**
   * Drop follow-output immediately. A jump to the latest reply's first line
   * calls this before scrolling so a later resize cannot pull the viewport
   * back to the real bottom.
   */
  releaseFollow: () => void;
}

/**
 * `use-stick-to-bottom` observes content growth. Observe the viewport too so a
 * flex sibling or window inset shrinking the available height cannot leave a
 * followed conversation floating above the real bottom. ResizeObserver is the
 * completion signal for every committed viewport size; no transition-duration
 * clock or custom resize-event pump is needed.
 */
function useStickyViewportResizeObserver(options: {
  itemCountRef: MutableRefObject<number>;
  stickyBottomRef: MutableRefObject<boolean>;
  scrollElement: HTMLElement | null;
  scrollToRealBottom: () => void;
  skipNextViewportResizeAutoScrollRef?: MutableRefObject<boolean>;
  suppressAutoScrollRef?: RefObject<boolean>;
}): void {
  const {
    itemCountRef,
    stickyBottomRef,
    scrollElement,
    scrollToRealBottom,
    skipNextViewportResizeAutoScrollRef,
    suppressAutoScrollRef,
  } = options;

  useEffect(() => {
    if (!scrollElement || typeof ResizeObserver === 'undefined') return undefined;

    let previousWidth = scrollElement.getBoundingClientRect().width;
    let previousHeight = scrollElement.getBoundingClientRect().height;
    let rafId: number | null = null;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width === previousWidth && height === previousHeight) continue;
        const heightChanged = height !== previousHeight;
        previousWidth = width;
        previousHeight = height;
        if (heightChanged && skipNextViewportResizeAutoScrollRef?.current) {
          skipNextViewportResizeAutoScrollRef.current = false;
          if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
          }
          continue;
        }
        if (!stickyBottomRef.current || itemCountRef.current <= 0) continue;
        if (suppressAutoScrollRef?.current || rafId !== null) continue;

        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (stickyBottomRef.current && !suppressAutoScrollRef?.current) {
            scrollToRealBottom();
          }
        });
      }
    });

    observer.observe(scrollElement);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [
    itemCountRef,
    scrollElement,
    scrollToRealBottom,
    skipNextViewportResizeAutoScrollRef,
    stickyBottomRef,
    suppressAutoScrollRef,
  ]);
}

export function useStickyScroll({
  sessionId,
  vlistRef,
  itemCount,
  onAtBottomChange,
  skipNextViewportResizeAutoScrollRef,
  suppressAutoScrollRef,
}: UseStickyScrollOptions): UseStickyScrollResult {
  const cachedPositionAtMountRef = useRef(getScrollPosition(sessionId));
  const stickToBottom = useStickToBottom({
    initial: cachedPositionAtMountRef.current?.type === 'offset' ? false : 'instant',
    resize: 'instant',
  });
  const {
    contentRef,
    scrollRef: stickToBottomScrollRef,
    scrollToBottom: scrollToBottomWithLock,
    state,
    stopScroll,
  } = stickToBottom;

  // `isAtBottom` returned by the library also includes its near-bottom
  // tolerance. The mutable state field is the actual follow lock: upward user
  // intent clears it, while an explicit scrollToBottom call restores it. Using
  // `escapedFromLock` here would leave the UI permanently escaped after that
  // explicit re-lock because it records history rather than the current lock.
  const isSticky = state.isAtBottom;
  const stickyBottomRef = useRef(isSticky);
  stickyBottomRef.current = isSticky;

  const itemCountRef = useRef(itemCount);
  itemCountRef.current = itemCount;

  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const initialScrollRestoredRef = useRef(false);
  const [initialScrollRestored, setInitialScrollRestored] = useState(false);

  const handleWheelUp = useCallback(
    (event: WheelEvent) => {
      if (event.deltaY < 0) stopScroll();
    },
    [stopScroll]
  );

  const setScrollRef = useCallback<RefCallback<HTMLDivElement>>(
    (nextScrollElement) => {
      const previousScrollElement = scrollElementRef.current;
      if (previousScrollElement === nextScrollElement) return;

      if (previousScrollElement) {
        previousScrollElement.removeEventListener('wheel', handleWheelUp);
      }
      contentRef(null);
      stickToBottomScrollRef(null);

      scrollElementRef.current = nextScrollElement;
      setScrollElement(nextScrollElement);
      if (!nextScrollElement) return;

      const contentElement = nextScrollElement.firstElementChild;
      if (!(contentElement instanceof HTMLElement)) return;

      stickToBottomScrollRef(nextScrollElement);
      contentRef(contentElement);
      nextScrollElement.addEventListener('wheel', handleWheelUp, { passive: true });
    },
    [contentRef, handleWheelUp, stickToBottomScrollRef]
  );

  const scrollToRealBottom = useCallback(() => {
    const currentScrollElement = scrollElementRef.current;
    scrollViewportToRealBottom({
      itemCount: itemCountRef.current,
      vlist: vlistRef.current,
      scrollElement: currentScrollElement,
      bottomOffset: getScrollBottomPaddingOffset(currentScrollElement),
    });
  }, [itemCountRef, vlistRef]);

  useEffect(() => {
    if (initialScrollRestoredRef.current || itemCount === 0) return;
    if (!vlistRef.current) return;

    const cachedState = cachedPositionAtMountRef.current;
    requestAnimationFrame(() => {
      const currentVlist = vlistRef.current;
      if (!currentVlist) return;

      if (cachedState?.type === 'offset') {
        stopScroll();
        currentVlist.scrollTo(cachedState.scrollOffset);
      } else {
        void scrollToBottomWithLock({ animation: 'instant' });
        scrollToRealBottom();
      }
      initialScrollRestoredRef.current = true;
      setInitialScrollRestored(true);
    });
  }, [itemCount, scrollToBottomWithLock, scrollToRealBottom, stopScroll, vlistRef]);

  // Search jumps and group expansion are deliberate reading-position changes.
  // Release follow in a layout effect so ResizeObserver cannot pull the list to
  // the end between the React commit and the caller's programmatic jump.
  useLayoutEffect(() => {
    if (suppressAutoScrollRef?.current) stopScroll();
  });

  const scrollToBottom = useCallback(() => {
    saveScrollPosition(sessionId, { type: 'end' });
    if (itemCountRef.current <= 0) return;
    void scrollToBottomWithLock({ animation: 'instant' });
    scrollToRealBottom();
  }, [itemCountRef, scrollToBottomWithLock, scrollToRealBottom, sessionId]);

  const releaseFollow = useCallback(() => {
    stickyBottomRef.current = false;
    stopScroll();
  }, [stopScroll]);

  const handleScroll = useCallback(
    (offset: number) => {
      const scrollOffset = scrollElementRef.current?.scrollTop ?? offset;
      const followingBottom = state.isAtBottom;
      saveScrollPosition(
        sessionId,
        followingBottom ? { type: 'end' } : { type: 'offset', scrollOffset }
      );
    },
    [sessionId, state]
  );

  const previousStickyRef = useRef(isSticky);
  useEffect(() => {
    if (previousStickyRef.current === isSticky) return;
    previousStickyRef.current = isSticky;
    onAtBottomChange?.(isSticky);
  }, [isSticky, onAtBottomChange]);

  // The library settles touch, selection, and scrollbar-drag intent after the
  // native scroll event. Persist that settled state as well as the per-event
  // offsets above, otherwise the final event in a gesture can leave the cache
  // saying "end" even though follow mode has been released.
  useEffect(() => {
    if (!initialScrollRestoredRef.current) return;
    const scrollOffset = scrollElementRef.current?.scrollTop ?? 0;
    saveScrollPosition(sessionId, isSticky ? { type: 'end' } : { type: 'offset', scrollOffset });
  }, [isSticky, sessionId]);

  useStickyViewportResizeObserver({
    itemCountRef,
    stickyBottomRef,
    scrollElement,
    scrollToRealBottom,
    skipNextViewportResizeAutoScrollRef,
    suppressAutoScrollRef,
  });

  return {
    scrollRef: setScrollRef,
    scrollElement,
    isSticky,
    scrollToBottom,
    initialScrollRestored,
    handleScroll,
    releaseFollow,
  };
}

/** One virtual row, only the fields the latest-reply jump needs. */
export type LatestReplyRow = {
  type: string;
  messageIndex: number;
  /**
   * Process chrome for this turn: worked summary, thought, tool group, footer.
   * The jump skips these and lands on the first body row.
   */
  process?: boolean;
};

export type LatestReplyRange = {
  /** Inclusive index of the reply's first body row. */
  start: number;
  /** Exclusive index just after the reply's last virtual row. */
  end: number;
};

export type LatestReplyViewport = {
  scrollOffset: number;
  scrollSize: number;
  viewportSize: number;
  replyStart: number;
  replyEnd: number;
};

export const JUMP_TO_LATEST_REPLY_LABEL = '↓ 最新答复';
export const JUMP_TO_LATEST_REPLY_GENERATING_LABEL = '↓ 正在回答';

export function findLatestAssistantReplyRange(
  rows: readonly LatestReplyRow[]
): LatestReplyRange | null {
  let messageIndex = -1;
  for (const row of rows) {
    if (row.type === 'assistant') messageIndex = row.messageIndex;
  }
  if (messageIndex < 0) return null;
  const turnStart = rows.findIndex(
    (row) => row.type === 'assistant' && row.messageIndex === messageIndex
  );
  if (turnStart < 0) return null;
  let end = turnStart + 1;
  while (
    end < rows.length &&
    rows[end]?.type === 'assistant' &&
    rows[end]?.messageIndex === messageIndex
  ) {
    end += 1;
  }
  let start = turnStart;
  for (let index = turnStart; index < end; index += 1) {
    if (!rows[index]?.process) {
      start = index;
      break;
    }
  }
  return { start, end };
}

export function measureAssistantReplyBox(input: {
  getOffset: (index: number) => number;
  getSize: (index: number) => number;
  startRow: number;
  endRow: number;
  leadingRowCount: number;
}): { replyStart: number; replyEnd: number; replyHeight: number } {
  const startIndex = input.startRow + input.leadingRowCount;
  const replyStart = input.getOffset(startIndex);
  let replyHeight = 0;
  for (let row = input.startRow; row < input.endRow; row += 1) {
    replyHeight += input.getSize(row + input.leadingRowCount);
  }
  return { replyStart, replyEnd: replyStart + replyHeight, replyHeight };
}

export function isReplyOutsideViewport(frame: LatestReplyViewport): boolean {
  const viewTop = frame.scrollOffset;
  const viewBottom = frame.scrollOffset + frame.viewportSize;
  return frame.replyEnd <= viewTop || frame.replyStart >= viewBottom;
}

export function shouldShowJumpToLatestReply(frame: LatestReplyViewport): boolean {
  if (!(frame.viewportSize > 0) || !(frame.replyEnd > frame.replyStart)) return false;
  const distanceFromBottom = Math.max(
    0,
    frame.scrollSize - frame.scrollOffset - frame.viewportSize
  );
  if (distanceFromBottom <= frame.viewportSize) return false;
  return isReplyOutsideViewport(frame);
}

export function isLatestReplyGenerating(input: {
  /** `null` when the transcript has no assistant turn yet. */
  assistantFinished: boolean | null;
  agentActivity: boolean;
}): boolean {
  if (input.agentActivity) return true;
  return input.assistantFinished === false;
}

export function jumpToLatestReplyLabel(generating: boolean): string {
  return generating ? JUMP_TO_LATEST_REPLY_GENERATING_LABEL : JUMP_TO_LATEST_REPLY_LABEL;
}

export function latestReplyJumpPresentation(input: {
  showScrollToLatest: boolean;
  frame: LatestReplyViewport | null;
  generating: boolean;
}): { visible: boolean; label: string } {
  const visible =
    input.showScrollToLatest && input.frame != null && shouldShowJumpToLatestReply(input.frame);
  return { visible, label: jumpToLatestReplyLabel(input.generating) };
}

/**
 * How far the conversation header covers the top of the scrollport.
 * Uses that bar's own bottom edge. Overlay mounts (the outline layer is
 * transparent, `pointer-events: none`, and fills the page) are not headers.
 */
export function measureCoveringHeaderHeight(scrollElement: HTMLElement): number {
  const scrollRect = scrollElement.getBoundingClientRect();
  let covered = 0;
  let node: HTMLElement | null = scrollElement.parentElement;
  while (node) {
    for (const child of node.children) {
      if (!(child instanceof HTMLElement)) continue;
      if (!child.hasAttribute('data-conversation-header')) continue;
      const rect = child.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.right <= scrollRect.left || rect.left >= scrollRect.right) continue;
      if (rect.top > scrollRect.top + 1) continue;
      const overlap = rect.bottom - scrollRect.top;
      if (overlap > covered) covered = overlap;
    }
    node = node.parentElement;
  }
  return Math.max(0, covered);
}

/** Virtua offset that puts the row's first line below a covering header. */
export function replyStartAlignmentOffset(itemOffsetDelta: number, headerHeight: number): number {
  return itemOffsetDelta - Math.max(0, headerHeight);
}

/** Virtua options that put a row's first line on the viewport's top edge. */
export function replyStartScrollOptions(offset: number): { align: 'start'; offset: number } {
  return { align: 'start', offset };
}

/**
 * Scroll target for the latest-reply button: the first body row of the last
 * assistant turn, after worked summaries and thoughts. Callers pass that index
 * to `scrollRowToTop`.
 */
export function requestLatestReplyJump(input: {
  rows: readonly LatestReplyRow[];
  releaseFollow: () => void;
  scrollToReplyStart: (rowIndex: number) => void;
}): number {
  const range = findLatestAssistantReplyRange(input.rows);
  if (!range) return -1;
  input.releaseFollow();
  input.scrollToReplyStart(range.start);
  return range.start;
}

export function shouldAutoParkAtReplyStart(input: {
  userOwnsScroll: boolean;
  replyJustFinished: boolean;
  replyHeight: number;
  viewportHeight: number;
}): boolean {
  if (input.userOwnsScroll || !input.replyJustFinished) return false;
  if (!(input.viewportHeight > 0)) return false;
  return input.replyHeight > input.viewportHeight;
}

/** Park a just-finished tall reply on its first line, unless the reader is scrolling. */
export function parkFinishedReply(input: {
  userOwnsScroll: boolean;
  replyJustFinished: boolean;
  replyHeight: number;
  viewportHeight: number;
  scrollToReplyStart: () => void;
}): void {
  if (!shouldAutoParkAtReplyStart(input)) return;
  input.scrollToReplyStart();
}
