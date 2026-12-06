// @vitest-environment jsdom

import React, { type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoroSidebar, type LoroSidebarProps } from '../src/components/loro-sidebar';
import { MobileHomeScreen } from '../src/components/mobile/mobile-home-screen';
import { MobileJiangongScreen } from '../src/components/mobile/mobile-jiangong-screen';
import { initI18n } from '../src/i18n';

const sidebarProps: LoroSidebarProps = {
  workspaceName: 'Lody',
  userEmail: 'local@lody.invalid',
  workspaces: [{ id: 'local-workspace', name: 'Lody' }],
  currentWorkspaceId: 'local-workspace',
  repoSections: [],
  chats: [],
};

function findButtonByText(host: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find(
    (button) => (button.textContent ?? '').trim() === text
  );
}

describe('phone archive entry', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    if (root) {
      flushSync(() => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function render(node: ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root?.render(node));
  }

  it('home header archive icon opens the archive page from the chat tab', () => {
    const onArchiveOpen = vi.fn();
    render(
      <MobileHomeScreen
        workspace={{ id: 'local-workspace', name: 'Lody' }}
        machines={[]}
        selectedTab="chat"
        localProjects={[]}
        githubRepositories={[]}
        chats={[]}
        labels={{ archiveToggleLabel: 'Archive' }}
        onArchiveOpen={onArchiveOpen}
      />
    );
    const archiveButton = container?.querySelector<HTMLButtonElement>(
      'header button[aria-label="Archive"]'
    );
    expect(archiveButton).not.toBeNull();
    archiveButton?.click();
    expect(onArchiveOpen).toHaveBeenCalledOnce();
  });

  it('home header archive icon stays reachable on the action overview', () => {
    const onArchiveOpen = vi.fn();
    render(
      <MobileHomeScreen
        workspace={{ id: 'local-workspace', name: 'Lody' }}
        machines={[]}
        selectedTab="chat"
        startOnHome
        localProjects={[]}
        githubRepositories={[]}
        chats={[]}
        labels={{ archiveToggleLabel: 'Archive' }}
        onArchiveOpen={onArchiveOpen}
      />
    );
    const archiveButton = container?.querySelector<HTMLButtonElement>(
      'header button[aria-label="Archive"]'
    );
    expect(archiveButton).not.toBeNull();
    archiveButton?.click();
    expect(onArchiveOpen).toHaveBeenCalledOnce();
  });

  it('jiangong mobile header opens the sidebar drawer', () => {
    const onOpenDrawer = vi.fn();
    render(
      <MobileJiangongScreen
        cards={[]}
        onBack={() => {}}
        onOpen={() => {}}
        onOpenDrawer={onOpenDrawer}
      />
    );
    const trigger = container?.querySelector<HTMLButtonElement>('button[aria-label="打开侧栏"]');
    expect(trigger).not.toBeNull();
    trigger?.click();
    expect(onOpenDrawer).toHaveBeenCalledOnce();
  });

  it('sidebar footer archive icon fires the archive navigation intent', () => {
    const onArchiveClicked = vi.fn();
    render(<LoroSidebar {...sidebarProps} onArchiveClicked={onArchiveClicked} />);
    const archiveButton = findButtonByText(container ?? document.body, 'Archive');
    expect(archiveButton).not.toBeNull();
    archiveButton?.click();
    expect(onArchiveClicked).toHaveBeenCalledOnce();
  });

  it('drawer overlay paints above page-level fixed chrome', async () => {
    const { MobileSidebarDrawer } = await import('../src/components/mobile/mobile-sidebar-drawer');
    render(
      <MobileSidebarDrawer open onOpenChange={() => {}} width={320}>
        <div>drawer content</div>
      </MobileSidebarDrawer>
    );
    const overlay = container?.querySelector<HTMLElement>('[role="dialog"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.className).toContain('z-50');
  });
});
