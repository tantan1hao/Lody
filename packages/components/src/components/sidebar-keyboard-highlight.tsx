import { useEffect } from 'react';
import { revealWindowedSidebarSession } from './sidebar-session-window';
import { useAtomValue } from 'jotai';
import {
  focusLayerAtom,
  sidebarHighlightIndexAtom,
  sidebarNavItemsAtom,
} from '@/atoms/focus-layer';

const HIGHLIGHT_CLASS = 'keyboard-nav-highlight';

/**
 * Get a CSS selector for the highlighted sidebar item.
 */
function getItemSelector(item: import('@/atoms/focus-layer').SidebarNavItem): string | null {
  switch (item.kind) {
    case 'session':
      return `[data-sidebar-session-id="${item.sessionId}"], [data-sidebar-updated-id="${item.sessionId}"]`;
    case 'group-header':
      return `[data-sidebar-group-key="${item.groupKey}"]`;
    case 'local-project':
      return `[data-sidebar-project-key="${item.machineId}:${item.localProjectId}"]`;
    case 'show-more':
      return `[data-sidebar-show-more="${item.groupKey}"]`;
    default:
      return null;
  }
}

/**
 * Manages the visual highlight for keyboard navigation in the sidebar.
 * Adds/removes a CSS class on the element matching the current highlight index.
 * Also scrolls the highlighted element into view.
 *
 * Mount this component inside the sidebar.
 */
export function SidebarKeyboardHighlight() {
  const focusLayer = useAtomValue(focusLayerAtom);
  const highlightIndex = useAtomValue(sidebarHighlightIndexAtom);
  const navItems = useAtomValue(sidebarNavItemsAtom);

  useEffect(() => {
    // Remove any existing highlight
    const prev = document.querySelector(`.${HIGHLIGHT_CLASS}`);
    if (prev) {
      prev.classList.remove(HIGHLIGHT_CLASS);
    }

    // Only show highlight when in L1
    if (focusLayer !== 'L1' || highlightIndex < 0) return undefined;

    const item = navItems[highlightIndex];
    if (!item) return undefined;

    const selector = getItemSelector(item);
    if (!selector) return undefined;

    let active = true;
    let el: Element | null = null;
    const highlight = () => {
      if (!active) return;
      el = document.querySelector(selector);
      el?.classList.add(HIGHLIGHT_CLASS);
      el?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    };
    if (item.kind === 'session' && !document.querySelector(selector)) {
      revealWindowedSidebarSession(item.sessionId, highlight);
    } else {
      highlight();
    }

    return () => {
      active = false;
      el?.classList.remove(HIGHLIGHT_CLASS);
    };
  }, [focusLayer, highlightIndex, navItems]);

  return null;
}
