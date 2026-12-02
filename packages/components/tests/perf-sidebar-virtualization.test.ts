// @vitest-environment jsdom

import { createStore } from 'jotai';
import { getSessionRoomId, type MachineId, type SessionId, type SessionMeta } from '@lody/shared';
import {
  patchDocMetaByRoomIdAtom,
  sessionMetaAtomFamily,
  sessionMetaCacheAtom,
  sidebarSessionMetasAtom,
} from '../src/atoms/doc-meta';
import { revealWindowedSidebarSession } from '../src/components/sidebar-session-window';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { LoroSidebar } from '../src/components/loro-sidebar';
import type { SidebarUpdatedItem } from '../src/components/sidebar-updated-session-list';
import { initI18n } from '../src/i18n';

it('mounts at most 120 session rows with 2,500 expanded sessions', async () => {
  await initI18n('en');
  const items: SidebarUpdatedItem[] = Array.from({ length: 2500 }, (_, index) => ({
    id: `session-${index}`,
    kind: 'chat',
    title: `Conversation ${index}`,
    sectionLabel: 'Chats',
    latestMessageAt: 1_800_000_000_000 - index * 1000,
    isPinned: index < 125,
  }));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    flushSync(() => {
      root.render(
        createElement(LoroSidebar, {
          workspaceName: 'Lody',
          userEmail: 'example@example.com',
          workspaces: [{ id: 'workspace', name: 'Lody' }],
          currentWorkspaceId: 'workspace',
          organizeMode: 'updated',
          pinnedItems: items.slice(0, 125),
          updatedItems: items.slice(125),
          updatedShowFullBuckets: { all: true },
          onToggleUpdatedShowFullBucket: () => {},
        })
      );
    });
    const viewport = container.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]')!;
    const [pinned, updated] = Array.from(
      container.querySelectorAll<HTMLElement>('[data-sidebar-session-window]')
    );
    // Give jsdom the geometry a browser supplies through layout. The scroll
    // handler and React rows below are the production implementations.
    Object.defineProperty(viewport, 'clientHeight', { value: 800 });
    pinned!.getBoundingClientRect = () => new DOMRect(0, -viewport.scrollTop, 240);
    updated!.getBoundingClientRect = () =>
      new DOMRect(0, Number.parseFloat(pinned!.style.height) + 32 - viewport.scrollTop, 240);
    flushSync(() => viewport.dispatchEvent(new Event('scroll')));

    const mountedCount = () => container.querySelectorAll('[data-sidebar-updated-id]').length;
    const initial = mountedCount();
    expect(container.querySelector('[data-sidebar-updated-id="session-0"]')).not.toBeNull();
    expect(initial).toBeLessThanOrEqual(120);
    expect(container.querySelector('[data-sidebar-updated-id="session-2499"]')).toBeNull();

    let tailRow: Element | null = null;
    flushSync(() =>
      revealWindowedSidebarSession('session-2499', () => {
        tailRow = container.querySelector('[data-sidebar-updated-id="session-2499"]');
      })
    );
    expect(tailRow).not.toBeNull();
    flushSync(() => viewport.dispatchEvent(new Event('scroll')));
    expect(container.querySelector('[data-sidebar-updated-id="session-0"]')).toBeNull();
    expect(mountedCount()).toBeLessThanOrEqual(120);
    console.info(`2,500 expanded sessions: ${initial} initial DOM rows, ${mountedCount()} at tail`);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});

it('publishes a single-session increment without invalidating other sessions', () => {
  const store = createStore();
  const metas = Object.fromEntries(
    Array.from({ length: 2500 }, (_, index) => {
      const id = `session-${index}` as SessionId;
      const meta: SessionMeta = {
        id,
        machineId: 'fixture-machine' as MachineId,
        createdAt: '2026-11-01T00:00:00.000Z',
        userId: 'fixture-user',
        cliType: 'builtin',
        agentType: 'codex',
        title: `Session ${index}`,
      };
      return [getSessionRoomId(id), meta];
    })
  );
  const openedRoom = getSessionRoomId('session-0' as SessionId);
  const changedRoom = getSessionRoomId('session-2499' as SessionId);
  store.set(sessionMetaCacheAtom, metas);
  const initial = store.get(sidebarSessionMetasAtom);
  const changes: string[] = [];
  const unsubscribeSidebar = store.sub(sidebarSessionMetasAtom, () => changes.push('sidebar'));
  const unsubscribeChat = store.sub(sessionMetaAtomFamily(openedRoom), () => changes.push('chat'));
  try {
    store.set(patchDocMetaByRoomIdAtom, changedRoom, { wf: { card: 'fixture', updatedAt: 1 } });
    expect(store.get(sessionMetaAtomFamily(changedRoom))?.wf?.updatedAt).toBe(1);
    expect(store.get(sidebarSessionMetasAtom)).toBe(initial);
    expect(changes).toEqual([]);

    const timings: number[] = [];
    for (let index = 0; index < 25; index++) {
      const started = performance.now();
      store.set(patchDocMetaByRoomIdAtom, changedRoom, { title: `Changed ${index}` });
      timings.push(performance.now() - started);
    }
    const after = store.get(sidebarSessionMetasAtom);
    expect(after.sessions[2499]?.title).toBe('Changed 24');
    expect(
      after.sessions.slice(0, -1).every((item, index) => item === initial.sessions[index])
    ).toBe(true);
    expect(changes).toEqual(Array.from({ length: 25 }, () => 'sidebar'));
    const p95 = timings.sort((left, right) => left - right)[23]!;
    expect(p95, `2,500-session meta patch p95 ${p95.toFixed(3)}ms`).toBeLessThan(10);
    console.info(`2,500-session meta patch p95 ${p95.toFixed(3)}ms`);
  } finally {
    unsubscribeChat();
    unsubscribeSidebar();
  }
});
