// @vitest-environment jsdom

import React, { useState } from 'react';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import postcss, { type AcceptedPlugin } from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import { chromium, type Browser, type Page } from '@playwright/test';
import { act } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { MobileSidebarDrawer } from '../src/components/mobile/mobile-sidebar-drawer';
import { LoroSidebar } from '../src/components/loro-sidebar';
import {
  resolveMobileGlassMode,
  watchMobileGlassMode,
} from '../src/components/mobile/mobile-glass';
import { useIsMobile } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';

const stylesheetPath = fileURLToPath(new NodeURL('../src/tailwind/index.css', import.meta.url));
const actionHomeStylesheetPath = fileURLToPath(
  new NodeURL('../src/components/mobile/mobile-action-home.css', import.meta.url)
);
const repositoryRoot = fileURLToPath(new NodeURL('../../../', import.meta.url));
let mobileTailwindCss: string;
let desktopBaseCss: string;

let browser: Browser;

type GlassPageOptions = {
  dark?: boolean;
  mobileGlass?: 'on' | 'off';
  setGlassAttribute?: boolean;
  reducedTransparency?: boolean;
  width?: number;
  content?: string;
  css?: string;
};

async function openGlassPage({
  dark = false,
  mobileGlass = 'on',
  setGlassAttribute = true,
  reducedTransparency = false,
  width = 390,
  content,
  css = mobileTailwindCss,
}: GlassPageOptions = {}): Promise<Page> {
  const page = await browser.newPage({
    colorScheme: dark ? 'dark' : 'light',
    viewport: { width, height: 844 },
  });
  if (reducedTransparency) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }],
    });
  }

  const card = dark ? '0 0% 15%' : '0 0% 100%';
  const background = dark ? '0 0% 10%' : '0 0% 98%';
  const foreground = dark ? '0 0% 96%' : '0 0% 10%';
  const glassMode = resolveMobileGlassMode({
    powerSaveEnabled: mobileGlass === 'off',
    supportsBackdropFilter: true,
    prefersReducedTransparency: reducedTransparency,
  });
  await page.setContent(
    '<style>*, *::before, *::after { animation: none !important; transition: none !important; }</style><style id="product-css">' +
      css +
      '</style>' +
      (content ??
        '<main class="mobile-home-app' +
          '"><div class="mobile-home-glass">Home glass</div><div class="mobile-home-group-heading">Group heading</div><div class="mobile-tabbar-glass">Tabbar</div><div class="mobile-glass-input-surface">Input</div><div class="mobile-glass-card">Card</div><div class="mobile-sidebar-drawer-panel">Panel</div><div class="mobile-sidebar-drawer-blur-layer"></div><button class="mobile-sidebar-drawer-tint">Tint</button></main>') +
      '<style>:root { --card: ' +
      card +
      '; --background: ' +
      background +
      '; --foreground: ' +
      foreground +
      '; --sidebar: ' +
      background +
      '; }</style>'
  );
  await page.locator('html').evaluate(
    (element, value) => {
      element.classList.toggle('dark', value.dark);
      if (value.setGlassAttribute) {
        element.dataset.glass = value.mode;
      }
    },
    { dark, mode: glassMode, setGlassAttribute }
  );
  return page;
}

async function readGlassStyles(page: Page) {
  return page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const read = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error('Missing ' + selector);
      const style = getComputedStyle(element);
      return {
        background: style.backgroundColor,
        filter: style.backdropFilter,
      };
    };
    const readLayer = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error('Missing ' + selector);
      const style = getComputedStyle(element);
      return {
        background: style.backgroundColor,
        filter: style.backdropFilter,
        display: style.display,
        opacity: style.opacity,
      };
    };

    return {
      variables: {
        alpha: root.getPropertyValue('--glass-alpha').trim(),
        inputAlpha: root.getPropertyValue('--glass-input-alpha').trim(),
        cardAlpha: root.getPropertyValue('--glass-card-alpha').trim(),
        panelAlpha: root.getPropertyValue('--glass-panel-alpha').trim(),
        blur: root.getPropertyValue('--glass-blur').trim(),
        drawerBlur: root.getPropertyValue('--glass-drawer-blur').trim(),
        saturation: root.getPropertyValue('--glass-saturation').trim(),
      },
      tabbar: read('.mobile-tabbar-glass'),
      input: read('.mobile-glass-input-surface'),
      card: read('.mobile-glass-card'),
      panel: read('.mobile-sidebar-drawer-panel'),
      homeGlass: read('.mobile-home-glass'),
      groupHeading: read('.mobile-home-group-heading'),
      blurLayer: readLayer('.mobile-sidebar-drawer-blur-layer'),
      tint: read('.mobile-sidebar-drawer-tint'),
    };
  });
}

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

describe('mobile glass drawer', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let originalScrollTo: typeof window.scrollTo;

  beforeAll(async () => {
    const compile = async (source: string) =>
      (await postcss([tailwindcss() as AcceptedPlugin]).process(source, { from: stylesheetPath }))
        .css;
    mobileTailwindCss = await compile(
      readFileSync(stylesheetPath, 'utf8') + '\n' + readFileSync(actionHomeStylesheetPath, 'utf8')
    );
    desktopBaseCss = await compile(
      execFileSync('git', ['show', 'ac35270:packages/components/src/tailwind/index.css'], {
        cwd: repositoryRoot,
        encoding: 'utf8',
      })
    );
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  }, 60_000);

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
    expect(dialog?.querySelector('.mobile-sidebar-drawer-blur-layer')).not.toBeNull();
    expect(dialog?.querySelector('.mobile-sidebar-drawer-tint')).not.toBeNull();

    const dismiss = dialog?.querySelector<HTMLButtonElement>('button[aria-label]');
    expect(dismiss).not.toBeNull();

    act(() => dismiss?.click());

    expect(view.querySelector('[role="dialog"]')).toBeNull();
    expect(view.querySelector('[data-testid="drawer-content"]')).not.toBeNull();
    expect(view.querySelector('.mobile-sidebar-drawer-blur-layer')).toBeNull();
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

  it('uses root glass variables for the mobile surfaces and their fallback paths', async () => {
    const defaultPage = await openGlassPage({ setGlassAttribute: false });
    const defaultStyles = await readGlassStyles(defaultPage);
    expect(defaultStyles.variables).toEqual({
      alpha: '',
      inputAlpha: '',
      cardAlpha: '',
      panelAlpha: '',
      blur: '',
      drawerBlur: '',
      saturation: '',
    });
    expect(defaultStyles.tabbar).toEqual({ background: 'rgb(255, 255, 255)', filter: 'none' });
    expect(defaultStyles.input).toEqual({ background: 'rgb(255, 255, 255)', filter: 'none' });
    expect(defaultStyles.card).toEqual({ background: 'rgb(255, 255, 255)', filter: 'none' });
    expect(defaultStyles.panel).toEqual({ background: 'rgb(250, 250, 250)', filter: 'none' });
    expect(defaultStyles.blurLayer).toEqual({
      background: 'rgba(0, 0, 0, 0)',
      filter: 'none',
      display: 'none',
      opacity: '1',
    });
    expect(defaultStyles.tint).toEqual({ background: 'rgb(17, 19, 24)', filter: 'none' });
    await defaultPage.close();

    const glassPage = await openGlassPage();
    const glass = await readGlassStyles(glassPage);
    expect(glass.variables).toEqual({
      alpha: '0.82',
      inputAlpha: '0.68',
      cardAlpha: '0.86',
      panelAlpha: '0.92',
      blur: '18px',
      drawerBlur: '12px',
      saturation: '130%',
    });
    expect(glass.tabbar).toEqual({
      background: 'rgba(255, 255, 255, 0.82)',
      filter: 'saturate(1.3) blur(18px)',
    });
    expect(glass.input).toEqual({
      background: 'rgba(255, 255, 255, 0.68)',
      filter: 'saturate(1.3) blur(18px)',
    });
    expect(glass.card).toEqual({
      background: 'rgba(255, 255, 255, 0.86)',
      filter: 'none',
    });
    expect(glass.panel).toEqual({
      background: 'rgba(250, 250, 250, 0.62)',
      filter: 'none',
    });
    expect(glass.blurLayer).toEqual({
      background: 'rgba(0, 0, 0, 0)',
      filter: 'blur(12px)',
      display: 'block',
      opacity: '1',
    });
    expect(glass.tint).toEqual({ background: 'rgb(17, 19, 24)', filter: 'none' });
    expect(glass.homeGlass).toEqual({
      background: 'rgba(250, 250, 250, 0.9)',
      filter: 'saturate(1.8) blur(20px)',
    });
    expect(glass.groupHeading).toEqual({
      background: 'rgba(250, 250, 250, 0.9)',
      filter: 'saturate(1.8) blur(20px)',
    });
    await glassPage.close();

    const powerSavePage = await openGlassPage({ dark: true, mobileGlass: 'off' });
    const powerSave = await readGlassStyles(powerSavePage);
    expect(powerSave.variables).toEqual({
      alpha: '',
      inputAlpha: '',
      cardAlpha: '',
      panelAlpha: '',
      blur: '',
      drawerBlur: '',
      saturation: '',
    });
    expect(powerSave.tabbar).toEqual({
      background: 'rgb(38, 38, 38)',
      filter: 'none',
    });
    expect(powerSave.input).toEqual({
      background: 'rgb(38, 38, 38)',
      filter: 'none',
    });
    expect(powerSave.card).toEqual({ background: 'rgb(38, 38, 38)', filter: 'none' });
    expect(powerSave.panel).toEqual({ background: 'rgb(26, 26, 26)', filter: 'none' });
    expect(powerSave.blurLayer).toEqual({
      background: 'rgba(0, 0, 0, 0)',
      filter: 'none',
      display: 'none',
      opacity: '1',
    });
    expect(powerSave.tint).toEqual({ background: 'rgb(17, 19, 24)', filter: 'none' });
    expect(powerSave.homeGlass).toEqual({ background: 'rgb(26, 26, 26)', filter: 'none' });
    expect(powerSave.groupHeading).toEqual({ background: 'rgb(26, 26, 26)', filter: 'none' });
    await powerSavePage.close();

    const reducedPage = await openGlassPage({ reducedTransparency: true });
    const reduced = await readGlassStyles(reducedPage);
    expect(reduced.variables).toEqual({
      alpha: '',
      inputAlpha: '',
      cardAlpha: '',
      panelAlpha: '',
      blur: '',
      drawerBlur: '',
      saturation: '',
    });
    expect(reduced.tabbar).toEqual({ background: 'rgb(255, 255, 255)', filter: 'none' });
    expect(reduced.input).toEqual({ background: 'rgb(255, 255, 255)', filter: 'none' });
    expect(reduced.card).toEqual({ background: 'rgb(255, 255, 255)', filter: 'none' });
    expect(reduced.panel).toEqual({ background: 'rgb(250, 250, 250)', filter: 'none' });
    expect(reduced.blurLayer).toEqual({
      background: 'rgba(0, 0, 0, 0)',
      filter: 'none',
      display: 'none',
      opacity: '1',
    });
    expect(reduced.tint).toEqual({ background: 'rgb(17, 19, 24)', filter: 'none' });
    expect(reduced.homeGlass).toEqual({ background: 'rgb(250, 250, 250)', filter: 'none' });
    expect(reduced.groupHeading).toEqual({ background: 'rgb(250, 250, 250)', filter: 'none' });
    await reducedPage.close();
  });

  it.each([
    { dark: false },
    { dark: true },
    { dark: false, mobileGlass: 'off' as const },
    { dark: true, reducedTransparency: true },
  ])('lets the drawer material show through the LoroSidebar root %j', async (options) => {
    const view = render(
      <MobileSidebarDrawer open onOpenChange={() => undefined}>
        <LoroSidebar
          workspaceName="Synthetic workspace"
          userEmail="fixture@example.invalid"
          workspaces={[]}
          currentWorkspaceId="fixture"
        />
      </MobileSidebarDrawer>
    );
    const page = await openGlassPage({ ...options, content: view.innerHTML });
    try {
      const styles = await page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('.mobile-sidebar-drawer-panel')!;
        const sidebar = panel.querySelector<HTMLElement>('.bg-sidebar')!;
        return {
          sidebar: getComputedStyle(sidebar).backgroundColor,
          panel: getComputedStyle(panel).backgroundColor,
          blurOpacity: getComputedStyle(
            document.querySelector('.mobile-sidebar-drawer-blur-layer')!
          ).opacity,
        };
      });
      expect(styles.sidebar).toBe('rgba(0, 0, 0, 0)');
      expect(styles.blurOpacity).toBe('1');
      expect(styles.panel).toBe(
        options.mobileGlass === 'off' || options.reducedTransparency
          ? options.dark
            ? 'rgb(26, 26, 26)'
            : 'rgb(250, 250, 250)'
          : options.dark
            ? 'rgba(26, 26, 26, 0.62)'
            : 'rgba(250, 250, 250, 0.62)'
      );
    } finally {
      await page.close();
    }
  });

  it('keeps the drawer blur layer fully opaque while the tint carries the dimming', async () => {
    const view = render(
      <MobileSidebarDrawer open onOpenChange={() => undefined}>
        <LoroSidebar
          workspaceName="Synthetic workspace"
          userEmail="fixture@example.invalid"
          workspaces={[]}
          currentWorkspaceId="fixture"
        />
      </MobileSidebarDrawer>
    );
    const page = await openGlassPage({ content: view.innerHTML });
    try {
      const inspect = () =>
        page.evaluate(() => {
          const blur = document.querySelector<HTMLElement>('.mobile-sidebar-drawer-blur-layer')!;
          const tint = document.querySelector<HTMLElement>('.mobile-sidebar-drawer-tint')!;
          return {
            blurOpacity: getComputedStyle(blur).opacity,
            blurDisplay: getComputedStyle(blur).display,
            blurFilter: getComputedStyle(blur).backdropFilter,
            tintOpacity: getComputedStyle(tint).opacity,
          };
        });

      const base = await inspect();
      expect(base.blurOpacity).toBe('1');
      expect(base.blurDisplay).toBe('block');
      expect(base.blurFilter).toBe('blur(12px)');

      // rv5 regression: an inline 0.28 on the blur layer made the old suite
      // pass while the drawer stopped reading as glass. The blur layer owns
      // full opacity; the tint layer carries the dimming.
      await page.locator('.mobile-sidebar-drawer-blur-layer').evaluate((element) => {
        (element as HTMLElement).style.opacity = '0.28';
      });
      const injected = await inspect();
      expect(injected.blurOpacity).toBe('0.28');
      expect(injected.tintOpacity).toBe(base.tintOpacity);

      await page.locator('.mobile-sidebar-drawer-blur-layer').evaluate((element) => {
        (element as HTMLElement).style.opacity = '';
      });
      expect((await inspect()).blurOpacity).toBe('1');
    } finally {
      await page.close();
    }
  });

  it('keeps the opaque page surface out of the mobile sheet so the page shows through', async () => {
    const view = render(
      <MobileSidebarDrawer open onOpenChange={() => undefined}>
        <div className="flow-root bg-background">
          <LoroSidebar
            className="w-full"
            workspaceName="Synthetic workspace"
            userEmail="fixture@example.invalid"
            workspaces={[]}
            currentWorkspaceId="fixture"
          />
        </div>
      </MobileSidebarDrawer>
    );
    const page = await openGlassPage({ content: view.innerHTML });
    try {
      const layers = await page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('.mobile-sidebar-drawer-panel')!;
        const wrapper = panel.querySelector<HTMLElement>('.flow-root.bg-background')!;
        const sidebar = wrapper.querySelector<HTMLElement>(':scope > .bg-sidebar')!;
        return {
          wrapper: getComputedStyle(wrapper).backgroundColor,
          sidebar: getComputedStyle(sidebar).backgroundColor,
          sheet: getComputedStyle(panel).backgroundColor,
        };
      });
      expect(layers.wrapper).toBe('rgba(0, 0, 0, 0)');
      expect(layers.sidebar).toBe('rgba(0, 0, 0, 0)');
      expect(layers.sheet).toBe('rgba(250, 250, 250, 0.62)');
    } finally {
      await page.close();
    }
  });

  it.each([768, 1280])(
    'preserves desktop computed styles from ac35270 at %ipx',
    async (width) => {
      installViewport(width);
      installMediaState({ mobile: false });
      const view = render(
        <>
          <main className="mobile-action-home">
            <h1 className="mobile-action-greeting">Workspace</h1>
            <article className="mobile-glass-card mobile-action-card">Card</article>
          </main>
          <LoroSidebar
            workspaceName="Synthetic workspace"
            userEmail="fixture@example.invalid"
            workspaces={[]}
            currentWorkspaceId="fixture"
          />
          <MobileSidebarDrawer open onOpenChange={() => undefined}>
            <LoroSidebar
              workspaceName="Synthetic drawer workspace"
              userEmail="fixture@example.invalid"
              workspaces={[]}
              currentWorkspaceId="fixture"
            />
          </MobileSidebarDrawer>
        </>
      );
      for (const dark of [false, true]) {
        for (const mobileGlass of ['on', 'off'] as const) {
          const page = await openGlassPage({
            width,
            dark,
            mobileGlass,
            content: view.innerHTML,
            css: desktopBaseCss,
          });
          try {
            const readDesktopStyles = () =>
              page.evaluate(() =>
                [...document.querySelectorAll<HTMLElement>('body *')].map((element) => {
                  const style = getComputedStyle(element);
                  return Object.fromEntries(
                    [...style].map((property) => [property, style.getPropertyValue(property)])
                  );
                })
              );
            const before = await readDesktopStyles();
            await page.locator('#product-css').evaluate((element, css) => {
              element.textContent = css;
            }, mobileTailwindCss);
            expect(await readDesktopStyles()).toEqual(before);
            expect(
              await page
                .locator('.bg-sidebar')
                .evaluateAll((elements) =>
                  elements.map((element) => getComputedStyle(element).backgroundColor)
                )
            ).toEqual(Array(2).fill(dark ? 'rgb(24, 24, 24)' : 'rgb(249, 249, 249)'));
          } finally {
            await page.close();
          }
        }
      }
    },
    30_000
  );

  it('turns glass off when power save, support, or transparency preferences disallow it', () => {
    expect(
      resolveMobileGlassMode({
        powerSaveEnabled: false,
        supportsBackdropFilter: true,
        prefersReducedTransparency: false,
      })
    ).toBe('on');
    expect(
      resolveMobileGlassMode({
        powerSaveEnabled: true,
        supportsBackdropFilter: true,
        prefersReducedTransparency: false,
      })
    ).toBe('off');
    expect(
      resolveMobileGlassMode({
        powerSaveEnabled: false,
        supportsBackdropFilter: false,
        prefersReducedTransparency: false,
      })
    ).toBe('off');
    expect(
      resolveMobileGlassMode({
        powerSaveEnabled: false,
        supportsBackdropFilter: true,
        prefersReducedTransparency: true,
      })
    ).toBe('off');
  });

  it('updates the root mode when reduced-transparency changes', () => {
    let listener: (() => void) | undefined;
    let removedListener: (() => void) | undefined;
    const media = {
      matches: false,
      addEventListener: (_type: string, nextListener: () => void) => {
        listener = nextListener;
      },
      removeEventListener: (_type: string, nextListener: () => void) => {
        removedListener = nextListener;
      },
    };

    const cleanup = watchMobileGlassMode({
      root: document.documentElement,
      powerSaveEnabled: false,
      matchMedia: () => media,
      supportsBackdropFilter: () => true,
    });
    expect(document.documentElement.dataset.glass).toBe('on');

    media.matches = true;
    listener?.();
    expect(document.documentElement.dataset.glass).toBe('off');

    cleanup();
    expect(removedListener).toBe(listener);
    expect(document.documentElement.dataset.glass).toBe('off');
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
