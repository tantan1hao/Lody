import { loadChatLanding, loadSessionDetail } from '@/lib/workspace-deferred-modules';
import { lazy, Suspense, useEffect, useRef, useState, useTransition } from 'react';
import { useAtomValue } from 'jotai';
import { useParams, useRouter, useSearch } from '@tanstack/react-router';
import type { SessionId } from '@lody/shared';
import { useSelfHostedConfig } from '@lody/platform/react';
import { isElectronRenderer } from '@/lib/electron';
import { MobileWorkspaceOverview } from './mobile-workspace-overview';
import type { MobileHomeViewSelection } from './mobile-home-screen';
import { AppThemeShell } from '@/components/app-theme-shell';
import { LoadingPlaceholder } from '@/components/loading-placeholder';
import { Drawer, DrawerContent, DrawerTitle } from '@/ui/drawer';
import { VaulDrawerBody } from '@/components/mobile/vaul-drawer-edge-back-zone';
import { mobileWorkspaceBaseContextAtom, type MobileWorkspaceBaseContext } from '@/atoms';
import { isNativeAppShell } from '@/lib/native-platform';
import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import { returnFromBrainOwner } from '@/components/jiangong/brain-owner-navigation';

const retryViewKey = 'lody:deferred-mobile-view';

function recoverMobileView(): MobileHomeViewSelection | undefined {
  try {
    const saved = sessionStorage.getItem(retryViewKey);
    if (!saved) return;
    const { path, selection }: { path?: unknown; selection?: Partial<MobileHomeViewSelection> } =
      JSON.parse(saved);
    if (
      path !== location.pathname + location.search ||
      !selection ||
      typeof selection.query !== 'string'
    )
      return;
    const { tab, query } = selection;
    if (tab === 'inbox' || tab === 'chat' || tab === 'projects' || tab === 'tasks') {
      return { tab, query, command: '' };
    }
  } catch {
    // Invalid or unavailable storage leaves the usual route selection in place.
  }
}

function rememberMobileRetryView(selection: MobileHomeViewSelection) {
  const path = location.pathname + location.search;
  globalThis.__lodyDeferredBeforeReload = () => {
    if (location.pathname + location.search !== path) return;
    try {
      sessionStorage.setItem(
        retryViewKey,
        JSON.stringify({
          path,
          selection: { ...selection, command: '' },
        })
      );
    } catch {
      // The active route is still preserved by the reload.
    }
  };
}

const CHAT_ROUTE_ID = '/$workspaceName/_auth/chat';
const SESSION_ROUTE_ID = '/$workspaceName/_auth/sessions/$sessionId';
const ChatLanding = lazy(() =>
  loadChatLanding().then(({ ChatLanding }) => ({ default: ChatLanding }))
);
const SessionDetail = lazy(loadSessionDetail);

/* Top offset for the session drawer's left-edge drag zone: it must clear the
   chrome above the conversation so the header back button and the horizontally
   scrolling tab strip stay tappable. = BaseHeader native height
   (`3.5rem + safe-area-top`, see page-headers/base-header.tsx) + SessionTabBar
   height (its `h-9` tablist = `2.25rem`). The ~1px tab-bar border is ignored
   (the strip would cover only that hairline, never the tabs themselves). */
const SESSION_DRAWER_BODY_TOP_INSET = 'calc(3.5rem + 2.25rem + var(--safe-area-top))';

type MobileChatSearch = {
  context?: MobileWorkspaceBaseContext['context'];
  machine?: string;
  project?: string;
  repo?: string;
};

function getMobileBaseChatSearch(base: MobileWorkspaceBaseContext): MobileChatSearch {
  if (base.context === 'local') {
    return {
      context: 'local',
      ...(base.machine && base.project ? { machine: base.machine, project: base.project } : {}),
    };
  }

  if (base.context === 'github') {
    return {
      context: 'github',
      ...(base.repo ? { repo: base.repo } : {}),
    };
  }

  if (base.context === 'chat') {
    return { context: 'chat' };
  }

  return {};
}

/**
 * Mobile workspace stack: home/project landing as a persistent base, with the
 * session detail page layered on top as a right-sliding drawer.
 *
 * WHY this shape (and not plain route swaps): on mobile we want the
 * home/project ↔ session-detail relationship to feel exactly like the
 * session-detail ↔ PR relationship — push a new surface on top, swipe/back to
 * pop it, and *see the layer underneath* during the transition. That only
 * works if the underlying page stays mounted. So:
 *
 *   - The `/chat` and `/sessions/$sessionId` routes both render `null` on
 *     mobile (see those route files); this component owns the rendering for
 *     both. Because it stays mounted across the chat↔session navigation, the
 *     base view is never torn down when you open a session —
 *     its scroll position and state survive, and it is genuinely visible
 *     beneath the session drawer.
 *   - The session overlay reuses the same Vaul right-drawer the PR view uses,
 *     so the open/close animation, interactive swipe-back, and "reveal the
 *     layer beneath" behavior are identical by construction. Vaul's drag is
 *     gated to a left-edge zone (the rest is `data-vaul-no-drag`) so only an
 *     edge swipe goes back; see `VaulDrawerBody` below.
 *
 * Base context: while `/chat` is the active route we read its search live (no
 * flash when deep-linking to a project page). Once the user drills into a
 * session the chat search is gone from the URL, so we fall back to the
 * remembered `mobileWorkspaceBaseContextAtom` (written by the chat route) so
 * the base keeps showing the page the session was opened from.
 */
export function MobileWorkspaceStack({ workspaceName }: { workspaceName: string }) {
  const { t } = useTranslation();
  const router = useRouter();
  const nativeShell = isNativeAppShell();
  const [drawerContainer, setDrawerContainer] = useState<HTMLDivElement | null>(null);
  const rememberedBase = useAtomValue(mobileWorkspaceBaseContextAtom);

  // Live chat search when on `/chat`; undefined on a session route.
  const liveChatSearch = useSearch({ from: CHAT_ROUTE_ID, shouldThrow: false });
  const base = liveChatSearch ?? rememberedBase;
  const selfHostedWeb = Boolean(useSelfHostedConfig()) && !isElectronRenderer() && !nativeShell;
  const [openedView, setOpenedView] = useState<MobileHomeViewSelection | undefined>(
    recoverMobileView
  );
  useEffect(() => {
    if (!openedView || !selfHostedWeb) return;
    rememberMobileRetryView(openedView);
    try {
      sessionStorage.removeItem(retryViewKey);
    } catch {
      // The restored selection has already been applied in this document.
    }
  }, [openedView, selfHostedWeb]);
  const [pendingTab, setPendingTab] = useState<MobileHomeViewSelection['tab']>();
  const [isPending, startTransition] = useTransition();
  const showOverview =
    selfHostedWeb && !openedView && !base.context && !base.machine && !base.project && !base.repo;

  const sessionParams = useParams({ from: SESSION_ROUTE_ID, shouldThrow: false });
  const sessionSearch = useSearch({ from: SESSION_ROUTE_ID, shouldThrow: false });
  const sessionId = sessionParams?.sessionId as SessionId | undefined;
  const open = sessionId != null;

  // Keep the last opened session's props sticky so the drawer still renders its
  // content while it slides *out* (the route — and thus `sessionId` — is gone
  // the instant we navigate back, but Vaul keeps the content mounted for the
  // close animation; without this the panel would animate out blank).
  const lastSessionRef = useRef<{
    id: SessionId;
    tab?: string;
    pr?: number;
    browser?: boolean;
  } | null>(null);
  if (sessionId) {
    lastSessionRef.current = {
      id: sessionId,
      tab: sessionSearch?.tab,
      pr: sessionSearch?.pr,
      browser: sessionSearch?.browser,
    };
  }
  const rendered = lastSessionRef.current;

  const handleClose = () => {
    if (returnFromBrainOwner(router.history)) return;
    // Do not use raw history.back() here. PR/browser drawers can push then
    // replace same-session history entries; popping one keeps `sessionId`
    // present, so Vaul has already written a half-open transform but controlled
    // `open` never becomes false. Replace the session entry with the remembered
    // base route so the drawer always leaves the session route.
    void router.navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName },
      search: getMobileBaseChatSearch(base),
      replace: true,
    });
  };

  return (
    <>
      {showOverview ? (
        <MobileWorkspaceOverview
          workspaceSlug={workspaceName}
          sessionOpen={open}
          pendingTab={isPending ? pendingTab : undefined}
          onOpenTab={(selection) => {
            rememberMobileRetryView(selection);
            setPendingTab(selection.tab);
            startTransition(() => setOpenedView(selection));
          }}
        />
      ) : (
        <ChatLanding
          workspaceSlug={workspaceName}
          preSelectedContext={base.context}
          preSelectedMachine={base.machine}
          preSelectedProject={base.project}
          preSelectedRepo={base.repo}
          initialMobileView={openedView}
        />
      )}
      {/* On web the drawer shares the content area below the network bar.
          Native keeps the viewport portal because its composer owns the keyboard offset. */}
      {!nativeShell && (
        <div
          ref={setDrawerContainer}
          className="pointer-events-none absolute inset-0 [&>[data-slot=drawer-overlay]]:absolute"
        />
      )}
      {/* repositionInputs is platform-scoped, not unconditionally off. On mobile
         web (`interactive-widget=resizes-content`) the keyboard shrinks the layout
         viewport, so vaul's visualViewport handler captures the shrunk height as
         "initial" and never restores it after the keyboard closes — the composer
         stays lifted (#2761). But in the native shell the keyboard overlays the
         content and `--native-keyboard-height` stays 0px on Android, so vaul's
         repositionInputs is the only thing lifting the composer above the keyboard
         and restoring it on close. Off on web, on natively.
         See context/mobile-keyboard.md. */}
      <Drawer
        direction="right"
        repositionInputs={nativeShell}
        container={drawerContainer}
        open={open && (nativeShell || drawerContainer !== null)}
        onOpenChange={(next) => {
          if (!next) handleClose();
        }}
      >
        {/* Do not apply root-level keyboard padding here. The session composer
           already lifts itself with `mb-[var(--native-keyboard-height)]`; adding
           the same offset on this drawer would stack both offsets and
           push the composer up by roughly two keyboard heights. */}
        <DrawerContent
          className={cn(
            'safe-areas w-full! max-w-none! inset-0 border-0 border-l-0! rounded-none',
            !nativeShell && 'absolute'
          )}
          data-sidebar-swipe-open-disabled
        >
          <DrawerTitle className="sr-only">
            {t('sessions.prTab.conversation', 'Conversation')}
          </DrawerTitle>
          {/* Edge-only interactive back: Vaul drives the drag but only from the
             left-edge zone (`topInset` clears the header + tab bar so the back
             button and tabs stay tappable). The session content is no-drag, so a
             center pan just scrolls/pans — code blocks, tables, and the image
             viewer never fight dismissal. See VaulDrawerBody. */}
          <VaulDrawerBody topInset={SESSION_DRAWER_BODY_TOP_INSET}>
            {rendered && (
              <AppThemeShell>
                <Suspense
                  fallback={<LoadingPlaceholder variant="content" title={t('common.loading')} />}
                >
                  <SessionDetail
                    sessionId={rendered.id}
                    urlTab={rendered.tab}
                    /* Nested PR/Browser drawers are themselves Vaul portals on
                     `document.body`. While this session drawer is closing we
                     still sticky-mount SessionDetail so the conversation can
                     slide out, but we must clear nested surface URL flags —
                     otherwise an open Browser/PR stays on top of Home for the
                     exit animation and flashes a few frames. */
                    urlPrNumber={open ? rendered.pr : undefined}
                    urlBrowser={open ? rendered.browser : false}
                    onMobileBack={handleClose}
                  />
                </Suspense>
              </AppThemeShell>
            )}
          </VaulDrawerBody>
        </DrawerContent>
      </Drawer>
    </>
  );
}
