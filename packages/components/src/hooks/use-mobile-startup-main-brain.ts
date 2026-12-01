import { useEffect, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useRouter } from '@tanstack/react-router';
import { isElectronRenderer } from '@/lib/electron';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { mainBrainSessionIdAtom } from '@/atoms/sidebar-state';
import { resolveMobileStartupSession } from '@/lib/main-brain-session';

/** Stop waiting for the session list after this; never jump in late. */
const STARTUP_WAIT_MS = 8000;

/* Once per page load. A deep link or going back to the list never re-triggers. */
let startupHandled = false;
const pageLoadedAt = Date.now();

/**
 * 手机网页版：打开时直接进主脑会话（没有主脑则进置顶的第一个会话）。
 * Pushes the session on top of the list so the back button returns to it.
 */
export function useMobileStartupMainBrain({
  enabled,
  workspaceName,
  onLanding,
}: {
  enabled: boolean;
  workspaceName: string | undefined;
  /** True only on the bare `/chat` landing (no project/context picked). */
  onLanding: boolean;
}): void {
  const router = useRouter();
  const sessionMetaCache = useAtomValue(sessionMetaCacheAtom);
  const savedSessionId = useAtomValue(mainBrainSessionIdAtom);
  const target = useMemo(
    () => resolveMobileStartupSession(Object.values(sessionMetaCache), savedSessionId),
    [sessionMetaCache, savedSessionId]
  );

  useEffect(() => {
    if (startupHandled || !enabled || !workspaceName) return;
    // Web (phone browser) only; the desktop app in a narrow window keeps its list.
    if (isElectronRenderer()) {
      startupHandled = true;
      return;
    }
    if (!onLanding || Date.now() - pageLoadedAt > STARTUP_WAIT_MS) {
      startupHandled = true;
      return;
    }
    if (!target) return;
    startupHandled = true;
    void router.navigate({
      to: '/$workspaceName/sessions/$sessionId',
      params: { workspaceName, sessionId: target.id },
    });
  }, [enabled, onLanding, router, target, workspaceName]);
}
