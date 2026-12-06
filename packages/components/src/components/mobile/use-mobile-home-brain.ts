import { useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import {
  buildPendingUserHistoryEntry,
  buildSessionTurnInputConfig,
  getServerNow,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { mainBrainSessionIdAtom } from '@/atoms/sidebar-state';
import type { useSessionActions } from '@/hooks/use-session-actions';
import { LOCAL_FULL_MAIN_BRAIN_ID } from '@/lib/local-full-board';
import { resolveMainBrainSession } from '@/lib/main-brain-session';
import { openMobileChatTab } from './mobile-patch-1202';

export function useMobileHomeBrain({
  workspaceSlug,
  sessions,
  userId,
  addSessionHistory,
}: {
  workspaceSlug: string;
  sessions: readonly SessionMeta[];
  userId: string | undefined;
  addSessionHistory: ReturnType<typeof useSessionActions>['addSessionHistory'];
}) {
  const savedSessionId = useAtomValue(mainBrainSessionIdAtom);
  const navigate = useNavigate();
  const openSession = useCallback(
    (sessionId: SessionId) =>
      navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
      }),
    [navigate, workspaceSlug]
  );
  const openChat = useCallback(
    () => openMobileChatTab({ sessions, savedSessionId, openSession, showList: () => {} }),
    [openSession, sessions, savedSessionId]
  );
  const handToBrain = useCallback(
    (sentence: string) => {
      const target = resolveMainBrainSession(sessions, savedSessionId);
      const text = sentence.trim();
      if (!target || !userId || !text) return false;
      const inputBlocks = [{ type: 'text' as const, text }];
      const inputConfig = buildSessionTurnInputConfig({
        inputBlocks,
        prompt: text,
        cliType: target.cliType,
        agentType: target.agentType,
      });
      const entry = buildPendingUserHistoryEntry({
        userId,
        inputBlocks,
        timestamp: new Date(getServerNow()).toISOString(),
        inputConfig,
      });
      if (!entry) return false;
      void addSessionHistory(target.id, entry, { dispatch: true })
        .then(() => openSession(target.id))
        .catch((error: unknown) => {
          console.error('Failed to hand radar item to main brain', error);
          if (target.id === LOCAL_FULL_MAIN_BRAIN_ID) void openSession(target.id);
        });
      return true;
    },
    [addSessionHistory, openSession, savedSessionId, sessions, userId]
  );
  return { openChat, handToBrain };
}
