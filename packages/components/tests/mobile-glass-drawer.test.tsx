// @vitest-environment jsdom

import React, { useState } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { MobileSidebarDrawer } from '../src/components/mobile/mobile-sidebar-drawer';
import {
  MobileWorkspaceTabBar,
  type MobileBottomTabBarTabSpec,
} from '../src/components/mobile/mobile-workspace-tabbar';
import { useIsMobile } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';

const mobileTailwindCss = readFileSync(
  resolve(process.cwd(), 'src/tailwind/index.css'),
  'utf8'
);

type MediaState = {
  mobile: boolean;
  reducedTransparency: boolean;
};

function installMediaState({ mobile, reducedTransparency = false }: MediaState) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches:
        (query.includes('max-width') && mobile) ||
        (query.includes('prefers-reduced-transparency') && reducedTransparency),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function installViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: width,
  });
}

function installDesktopIdentity() {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 Safari/605.1.15',
  });
  Object.defineProperty(window.navigator, 'userAgentData', {
    configurable: true,
    value: undefined,
  });
}

function setScrollY(value: number) {
  Object.defineProperty(window, 'scrollY', {
    configurable: true,
    value,
  });
}

function DrawerHarness({ initialOpen = false }: { initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);

  return (
    <>
      <button type="button" data-testid="drawer-trigger" onClick={() => setOpen(true)}>
        Open navigation
      </button>
      <main data-testid="page-content">Page content</main>
      <MobileSidebarDrawer open={open} onOpenChange={setOpen}>
        <div data-testid="drawer-content">
          <button type="button" data-testid="drawer-action">
            Drawer action
          </button>
        </div>
      </MobileSidebarDrawer>
    </>
  );
}

function ResponsiveDrawerProbe() {
  const isMobile = useIsMobile();
  return isMobile ? (
    <MobileSidebarDrawer open={false} onOpenChange={() => undefined}>
      <div data-testid="mobile-drawer-content">Mobile drawer</div>
    </MobileSidebarDrawer>
  ) : (
    <div data-testid="desktop-content">Desktop content</div>
  );
}

const glassTabs: ReadonlyArray<MobileBottomTabBarTabSpec<'chat' | 'projects'>> = [
  { key: 'chat', ios: 'Chat', material: 'Chat', label: 'Chat' },
  { key: 'projects', ios: 'Projects', material: 'Projects', label: 'Projects' },
];

function MobileGlassChromeProbe() {
  return (
    <MobileWorkspaceTabBar
      tabs={glassTabs}
      selectedTab="chat"
      onTabSelect={() => undefined}
      theme="ios"
    />
  );
}

describe('mobile glass drawer', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let originalScrollTo: typeof window.scrollTo;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    installViewport(390);
    installDesktopIdentity();
    installMediaState({ mobile: true });
    originalScrollTo = window.scrollTo;
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    document.body.style.cssText = '';
    document.documentElement.style.cssText = '';
    window.scrollTo = originalScrollTo;
    Reflect.deleteProperty(window.navigator, 'userAgent');
    Reflect.deleteProperty(window.navigator, 'userAgentData');
    vi.restoreAllMocks();
  });

  function render(element: React.ReactElement) {
    root = createRoot(container!);
    flushSync(() => root?.render(element));
    return container!;
  }

  it('opens the drawer and closes it through the visible dismiss surface', () => {
    const view = render(<DrawerHarness />);
    const trigger = view.querySelector<HTMLButtonElement>('[data-testid="drawer-trigger"]')!;

    act(() => trigger.click());

    const dialog = view.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('[data-testid="drawer-content"]')).not.toBeNull();
    expect(document.activeElement).toBe(dialog?.querySelector('aside'));

    const dismiss = dialog?.querySelector<HTMLButtonElement>('button[aria-label]');
    expect(dismiss).not.toBeNull();

    act(() => dismiss?.click());

    expect(view.querySelector('[role="dialog"]')).toBeNull();
    expect(view.querySelector('[data-testid="drawer-content"]')).not.toBeNull();
  });

  it('restores the opener focus and page scroll position after closing', () => {
    const scrollTo = vi.fn((_: number, y: number) => setScrollY(y));
    window.scrollTo = scrollTo as typeof window.scrollTo;
    setScrollY(184);
    document.body.style.overflow = 'auto';
    document.body.style.touchAction = 'auto';

    const view = render(<DrawerHarness />);
    const trigger = view.querySelector<HTMLButtonElement>('[data-testid="drawer-trigger"]')!;
    trigger.focus();

    act(() => trigger.click());
    expect(document.activeElement).toBe(view.querySelector('[role="dialog"] > aside'));
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.body.style.touchAction).toBe('none');

    const drawerAction = view.querySelector<HTMLButtonElement>('[data-testid="drawer-action"]')!;
    drawerAction.focus();
    expect(document.activeElement).toBe(drawerAction);
    setScrollY(0);

    const dismiss = view.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label]')!;
    act(() => dismiss.click());

    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe('auto');
    expect(document.body.style.touchAction).toBe('auto');
    expect(scrollTo).toHaveBeenCalledWith(0, 184);
    expect(window.scrollY).toBe(184);
  });

  it('does not add a backdrop filter to mobile chrome when transparency is reduced or unsupported', () => {
    installMediaState({ mobile: true, reducedTransparency: true });
    const view = render(
      <>
        <DrawerHarness initialOpen />
        <MobileGlassChromeProbe />
      </>
    );

    expect(view.querySelector('.mobile-tabbar-glass')).not.toBeNull();
    expect(view.querySelector('[role="dialog"] > aside')).not.toBeNull();
    expect(mobileTailwindCss).toContain(
      '@supports ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px)))'
    );
    expect(mobileTailwindCss).toContain(
      '@supports not ((-webkit-backdrop-filter: blur(1px)) or (backdrop-filter: blur(1px)))'
    );
    expect(mobileTailwindCss).toMatch(
      /@media \(prefers-reduced-transparency: reduce\)[\s\S]*?\.mobile-sidebar-drawer-backdrop[\s\S]*?-webkit-backdrop-filter: none;[\s\S]*?backdrop-filter: none;/
    );
    expect(mobileTailwindCss).toMatch(
      /html\[data-mobile-glass='off'\][\s\S]*?\.mobile-glass-input-surface[\s\S]*?-webkit-backdrop-filter: none;[\s\S]*?backdrop-filter: none;/
    );

    const mobileGlassCss = mobileTailwindCss.slice(
      mobileTailwindCss.indexOf('/* Bottom dock pill surface'),
      mobileTailwindCss.indexOf('.mobile-home-tabbar')
    );
    expect(mobileGlassCss).toContain('-webkit-backdrop-filter: saturate(130%) blur(18px)');
    expect(mobileGlassCss).toContain('backdrop-filter: saturate(130%) blur(18px)');
    expect(mobileGlassCss).toContain('-webkit-backdrop-filter: none');
    expect(mobileGlassCss).toContain('backdrop-filter: none');
  });

  it('does not render mobile chrome at the desktop breakpoint', () => {
    installViewport(768);
    installMediaState({ mobile: false });
    const view = render(<ResponsiveDrawerProbe />);

    expect(view.querySelector('[data-testid="desktop-content"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="mobile-drawer-content"]')).toBeNull();
    expect(view.querySelector('.mobile-tabbar-glass')).toBeNull();
    expect(view.querySelector('[role="dialog"]')).toBeNull();
  });
});
