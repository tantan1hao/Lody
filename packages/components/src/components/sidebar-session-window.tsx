import { useDndMonitor } from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
  type SortingStrategy,
} from '@dnd-kit/sortable';
import {
  createContext,
  Fragment,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { useStore } from 'jotai';
import {
  focusLayerAtom,
  sidebarHighlightIndexAtom,
  sidebarNavItemsAtom,
} from '@/atoms/focus-layer';
import { useLatestRef } from '@/hooks/use-latest-ref';
import type { OpenedBySessionTreeNode } from '@/lib/session-opened-by-tree';
import { sidebarSessionSortableId } from '@/lib/sidebar-session-order';

const VIEWPORT_SELECTOR = '[data-radix-scroll-area-viewport].lody-sidebar-viewport';
const CLOSED_DRAWER_SELECTOR = '[data-sidebar-drawer-closed]';
const REVEAL_EVENT = 'lody:sidebar-reveal-session';
const OVERSCAN_PX = 132;
// At the smallest 35px row pitch this leaves room under the 120-row budget
// for partially visible rows and the retained sortable roots.
export const SIDEBAR_MAX_SCROLL_HEIGHT = 3840;

export const SidebarWindowingContext = createContext(false);

type RevealRequest = { id: string; onMount: () => void };

export function revealWindowedSidebarSession(id: string, onMount: () => void) {
  window.dispatchEvent(new CustomEvent<RevealRequest>(REVEAL_EVENT, { detail: { id, onMount } }));
}

export function SidebarSessionWindow<T>({
  nodes,
  rowPitch,
  selectedId,
  children,
}: {
  nodes: OpenedBySessionTreeNode<T>[];
  /** Row height plus the one-pixel gap. */
  rowPitch: number;
  selectedId?: string | null;
  children: (node: OpenedBySessionTreeNode<T>, reorderRootIds: string[]) => ReactNode;
}) {
  const enabled = useContext(SidebarWindowingContext);
  const store = useStore();
  const elementRef = useRef<HTMLDivElement>(null);
  const pendingReveal = useRef<RevealRequest | null>(null);
  const lastSelection = useRef<string | null>(null);
  const [range, setRange] = useState<{ start: number; end: number } | null>(null);
  const indices = useMemo(() => new Map(nodes.map((node, index) => [node.id, index])), [nodes]);
  const currentIndices = useLatestRef(indices);
  const previousRootIds = useRef<string[]>([]);
  const reorderRootIds = useMemo(() => {
    const next = nodes.filter((node) => node.depth === 0).map((node) => node.id);
    const previous = previousRootIds.current;
    if (previous.length === next.length && next.every((id, index) => id === previous[index])) {
      return previous;
    }
    previousRootIds.current = next;
    return next;
  }, [nodes]);
  const [drag, setDrag] = useState<{ id: string; keyboard: boolean; overId: string } | null>(null);
  useDndMonitor({
    onDragStart({ active, activatorEvent }) {
      const id = active.data.current?.sessionId;
      if (typeof id === 'string' && indices.has(id)) {
        setDrag({ id, keyboard: activatorEvent.type === 'keydown', overId: id });
      }
    },
    onDragOver({ over }) {
      const id = over?.data.current?.sessionId;
      if (typeof id !== 'string' || !indices.has(id)) return;
      setDrag((previous) =>
        previous?.keyboard && previous.overId !== id ? { ...previous, overId: id } : previous
      );
    },
    onDragEnd: () => setDrag(null),
    onDragCancel: () => setDrag(null),
  });

  // A retained offscreen source is not physically adjacent to the window.
  // Displace its visible neighbors by one row, independent of the gap.
  const windowSortingStrategy = useMemo<SortingStrategy>(
    () => (args) => {
      const { activeIndex, overIndex, index } = args;
      if (index === activeIndex) return verticalListSortingStrategy(args);
      const y =
        activeIndex < index && index <= overIndex
          ? -rowPitch
          : overIndex <= index && index < activeIndex
            ? rowPitch
            : 0;
      return { x: 0, y, scaleX: 1, scaleY: 1 };
    },
    [rowPitch]
  );

  const selectedIndex = selectedId ? indices.get(selectedId) : undefined;
  useLayoutEffect(() => {
    const element = elementRef.current;
    const viewport = element?.closest<HTMLElement>(VIEWPORT_SELECTOR);
    if (!enabled || !element || !viewport) return;

    const relativeTop = () =>
      element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    const update = () => {
      if (viewport.closest(CLOSED_DRAWER_SELECTOR)) {
        setRange((previous) =>
          previous?.start === 0 && previous.end === 0 ? previous : { start: 0, end: 0 }
        );
        return;
      }
      const height = Math.min(
        viewport.clientHeight || window.innerHeight,
        SIDEBAR_MAX_SCROLL_HEIGHT
      );
      const overscan = Math.min(OVERSCAN_PX, (SIDEBAR_MAX_SCROLL_HEIGHT - height) / 2);
      const top = relativeTop();
      const start = Math.max(0, Math.min(nodes.length, Math.floor((-top - overscan) / rowPitch)));
      const end = Math.max(
        start,
        Math.min(nodes.length, Math.ceil((height - top + overscan) / rowPitch))
      );
      setRange((previous) =>
        previous?.start === start && previous.end === end ? previous : { start, end }
      );
    };
    const scrollToIndex = (index: number) => {
      const top = relativeTop() + index * rowPitch;
      if (top < 0) viewport.scrollTop += top;
      else if (top + rowPitch > viewport.clientHeight) {
        viewport.scrollTop += top + rowPitch - viewport.clientHeight;
      }
      update();
    };
    const reveal = (event: Event) => {
      if (viewport.closest(CLOSED_DRAWER_SELECTOR)) return;
      const request = (event as CustomEvent<RevealRequest>).detail;
      const index = currentIndices.current.get(request.id);
      if (index === undefined) return;
      pendingReveal.current = request;
      scrollToIndex(index);
    };

    if (selectedId && selectedIndex !== undefined) {
      if (lastSelection.current !== selectedId && viewport.clientHeight > 0) {
        scrollToIndex(selectedIndex);
      }
      lastSelection.current = selectedId;
    } else {
      lastSelection.current = null;
    }
    update();

    viewport.addEventListener('scroll', update, { passive: true });
    window.addEventListener(REVEAL_EVENT, reveal);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(viewport);
    if (viewport.firstElementChild) observer?.observe(viewport.firstElementChild);
    return () => {
      window.removeEventListener(REVEAL_EVENT, reveal);
      viewport.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [currentIndices, enabled, nodes.length, rowPitch, selectedId, selectedIndex]);

  const start = range?.start ?? 0;
  const end = enabled ? (range?.end ?? 0) : nodes.length;
  const mounted = useMemo(() => {
    const rows = nodes.slice(start, end).map((node, offset) => ({ node, index: start + offset }));
    if (!drag) return rows;
    const retain = (id: string | undefined) => {
      const index = id ? indices.get(id) : undefined;
      if (index === undefined || rows.some((row) => row.index === index)) return;
      const node = nodes[index];
      if (node) rows.push({ node, index });
    };
    retain(drag.id);
    if (drag.keyboard) {
      const over = reorderRootIds.indexOf(drag.overId);
      // The keyboard sensor needs the next root even when its predecessor
      // has enough expanded children to fill the viewport.
      for (const offset of [-1, 0, 1]) retain(reorderRootIds[over + offset]);
    }
    return rows.sort((left, right) => left.index - right.index);
  }, [drag, end, indices, nodes, reorderRootIds, start]);
  const sortableIds = useMemo(
    () =>
      mounted
        .filter(({ node }) => node.depth === 0)
        .map(({ node }) => sidebarSessionSortableId(node.id)),
    [mounted]
  );

  useLayoutEffect(() => {
    const highlighted = store.get(sidebarNavItemsAtom)[store.get(sidebarHighlightIndexAtom)];
    if (enabled && store.get(focusLayerAtom) === 'L1' && highlighted?.kind === 'session') {
      const id = globalThis.CSS?.escape(highlighted.sessionId) ?? highlighted.sessionId;
      elementRef.current
        ?.querySelector(`[data-sidebar-session-id="${id}"], [data-sidebar-updated-id="${id}"]`)
        ?.classList.add('keyboard-nav-highlight');
    }
    const request = pendingReveal.current;
    if (request && mounted.some(({ node }) => node.id === request.id)) {
      pendingReveal.current = null;
      request.onMount();
    }
  }, [enabled, mounted, store]);

  return (
    <div
      ref={elementRef}
      data-sidebar-session-window={enabled ? '' : undefined}
      style={enabled ? { height: Math.max(0, nodes.length * rowPitch - 1) } : undefined}
      className={enabled ? 'relative' : 'flex flex-col gap-px'}
    >
      <SortableContext
        items={sortableIds}
        strategy={enabled ? windowSortingStrategy : verticalListSortingStrategy}
      >
        {mounted.map(({ node, index }) =>
          enabled ? (
            <div key={node.id} className="absolute inset-x-0" style={{ top: index * rowPitch }}>
              {children(node, reorderRootIds)}
            </div>
          ) : (
            <Fragment key={node.id}>{children(node, reorderRootIds)}</Fragment>
          )
        )}
      </SortableContext>
    </div>
  );
}
