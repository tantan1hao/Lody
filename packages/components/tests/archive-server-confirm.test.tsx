// @vitest-environment jsdom
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { LoroRepo } from 'loro-repo';
import { StreamsTransportAdapter } from 'loro-repo/transport/streams';
import { createSelfHostedPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  getSessionRoomId,
  SessionStatusFactory,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { expect, it } from 'vitest';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { SessionHeaderMenu } from '../src/components/sessions/session-chat-interface';
import { AuthenticatedConvexContext } from '../src/hooks/use-authenticated-convex';
import { initI18n } from '../src/i18n';
import { useSessionActions } from '../src/hooks/use-session-actions';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const workspaceId = 'lw_archive_fixture' as WorkspaceId;
const session = {
  id: 'archive-confirm-fixture',
  machineId: 'archive-fixture-machine',
  userId: 'local:owner',
  title: 'Archive fixture',
  cliType: 'builtin',
  agentType: 'codex',
  createdAt: '2026-12-06T00:00:00.000Z',
  isArchived: false,
  status: SessionStatusFactory.idle(),
} as SessionMeta;
const roomId = getSessionRoomId(session.id);

function ArchiveMenu({ onArchive }: { onArchive: (action: Promise<void>) => void }) {
  const actions = useSessionActions();
  return (
    <SessionHeaderMenu
      session={session}
      onCopyUrl={() => {}}
      onOpenSearch={() => {}}
      onArchive={() => onArchive(actions.archiveSession(session.id))}
      t={(_key, fallback) => fallback}
    />
  );
}

it('writes and confirms the archive from the menu, and rolls back a rejected confirmation', async () => {
  await initI18n('en');
  const dir = await mkdtemp(join(tmpdir(), 'lody-archive-confirm-'));
  const child = spawn(
    process.execPath,
    [
      resolve('../loro-streams-rpc/node_modules/@loro-dev/loro-cli/bin/loro.mjs'),
      'dev',
      '--host',
      '127.0.0.1',
      '--port',
      process.env.WF_PORT_BASE ? String(Number(process.env.WF_PORT_BASE) + 6) : '0',
      '--db-path',
      join(dir, 'streams.sqlite'),
      '--protocol',
      'http1',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const page = await LoroRepo.create({ metaDebounceCommitMs: 0 });
  const reader = await LoroRepo.create({});
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    let baseUrl: string | undefined;
    for await (const line of lines) {
      if (line.startsWith('baseUrl: ')) {
        baseUrl = line.slice('baseUrl: '.length);
        break;
      }
    }
    if (!baseUrl) throw new Error('Isolated Streams server did not start');
    expect((await fetch(baseUrl + '/ds/lody', { method: 'PUT' })).ok).toBe(true);
    for (const repo of [page, reader]) {
      await repo.addTransport(
        'cloud',
        new StreamsTransportAdapter({
          baseUrl,
          bucketId: 'lody',
          metaStreamId: 'archive-fixture-meta',
        })
      );
    }
    const syncMeta = { scope: 'meta', requireTransports: ['cloud'] } as const;
    await reader.upsertDocMeta(roomId, session);
    await reader.sync(syncMeta);
    await page.sync(syncMeta);

    const unavailable = async (): Promise<never> => {
      throw new Error('This archive fixture has no session body');
    };
    const writer = createDirectWorkspaceWriter({
      repo: page,
      acquireSessionStore: unavailable,
      releaseSessionStoreRef: () => {},
      acquirePreviewVisualCommentStore: unavailable,
      releasePreviewVisualCommentStoreRef: () => {},
    });
    const store = createStore();
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'local');
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'local',
      repo: page,
      writer,
    } as WorkspaceRuntime);
    const platform = createSelfHostedPlatformProvider({
      controlOrigin: baseUrl,
      session: createStaticStore({ status: 'unauthenticated' }),
      workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
      config: createStaticStore({ status: 'loading' }),
      syncMode: 'cloud',
    });

    let action: Promise<'confirmed' | 'rejected'> | undefined;
    await act(async () =>
      root.render(
        <Provider store={store}>
          <PlatformContext.Provider value={platform}>
            <AuthenticatedConvexContext.Provider
              value={{
                authSessionId: null,
                isAuthenticated: false,
                isLoading: false,
                confirmedUnauthenticated: true,
                isRecovering: false,
                claimAutomaticCommand: () => false,
                requestAuthRecovery: () => {},
              }}
            >
              <ArchiveMenu
                onArchive={(pending) => {
                  action = pending.then(
                    () => 'confirmed',
                    () => 'rejected'
                  );
                }}
              />
            </AuthenticatedConvexContext.Provider>
          </PlatformContext.Provider>
        </Provider>
      )
    );

    async function clickArchive() {
      action = undefined;
      const trigger = container.querySelector('button[aria-label="More actions"]');
      expect(trigger).toBeInstanceOf(HTMLButtonElement);
      await act(async () => {
        trigger?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      });
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (candidate) => candidate.textContent?.trim() === 'Archive session'
      );
      expect(item).toBeInstanceOf(HTMLElement);
      await act(async () => item?.click());
      if (!action) throw new Error('Archive menu did not start the action');
      return action;
    }

    expect(await clickArchive()).toBe('confirmed');
    await reader.sync(syncMeta);
    expect((await reader.getDocMeta(roomId))?.meta.isArchived).toBe(true);
    expect((await page.getDocMeta(roomId))?.meta.isArchived).toBe(true);

    await reader.upsertDocMeta(roomId, { isArchived: false });
    await reader.sync(syncMeta);
    await page.sync(syncMeta);
    expect((await page.getDocMeta(roomId))?.meta.isArchived).toBe(false);
    await page.removeTransport('cloud');
    expect(await clickArchive()).toBe('rejected');
    expect((await page.getDocMeta(roomId))?.meta.isArchived).toBe(false);
    await reader.sync(syncMeta);
    expect((await reader.getDocMeta(roomId))?.meta.isArchived).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    await Promise.all([page.destroy(), reader.destroy()]);
    lines.close();
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
