import { useCallback } from 'react';
import { atom, useAtom, useAtomValue } from 'jotai';
import { useRouter } from '@tanstack/react-router';
import { toast } from 'sonner';
import { getSessionRoomId, type LocalProjectId, type SessionId } from '@lody/shared';
import { activeWorkspaceRuntimeAtom, userAtom } from '@/atoms';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { mainBrainSessionIdAtom } from '@/atoms/sidebar-state';
import { useSessionActions } from '@/hooks/use-session-actions';
import { LOCAL_FULL_MAIN_BRAIN_ID } from '@/lib/local-full-board';
import { prepareAndWriteLocalProject } from '@/lib/local-project-import';
import {
  MAIN_BRAIN_PREFERRED_MACHINE_ID,
  MAIN_BRAIN_TITLE,
  formatMainBrainArchiveTitle,
  getMainBrainCandidateRootPaths,
  isClaudeAgentConfig,
  resolveMainBrainSession,
  selectMainBrainAgentConfig,
} from '@/lib/main-brain-session';
import { useWorkspaceRouteTargetSlug } from '../providers/workspace-route-target';

// Shared busy guard across sidebar & session header so concurrent clicks cannot
// create duplicate main brain sessions.
const mainBrainBusyAtom = atom(false);
export const pendingMainBrainMessageAtom = atom<{ sessionId: SessionId; text: string } | null>(
  null
);

export const pendingMainBrainDraftAtom = atom<{ sessionId: SessionId; text: string } | null>(null);

export const resolvedMainBrainSessionAtom = atom((get) => {
  const cache = get(sessionMetaCacheAtom);
  const savedSessionId = get(mainBrainSessionIdAtom);
  const saved = savedSessionId ? cache[getSessionRoomId(savedSessionId as SessionId)] : undefined;
  if (saved && saved.id !== LOCAL_FULL_MAIN_BRAIN_ID && !saved.isArchived && !saved.parentSessionId)
    return saved;
  const sessions = Object.values(cache);
  const preview = cache[getSessionRoomId(LOCAL_FULL_MAIN_BRAIN_ID)];
  if (!preview) return resolveMainBrainSession(sessions, savedSessionId);
  return (
    resolveMainBrainSession(
      sessions.filter((session) => session.id !== LOCAL_FULL_MAIN_BRAIN_ID),
      savedSessionId
    ) ?? resolveMainBrainSession([preview], savedSessionId)
  );
});

export function useMainBrainSession() {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const user = useAtomValue(userAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const allAgentConfigs = useAtomValue(getAllAgentConfigAtom);
  const [savedSessionId, setSavedSessionId] = useAtom(mainBrainSessionIdAtom);
  const [isBusy, setIsBusy] = useAtom(mainBrainBusyAtom);
  const workspaceSlug = useWorkspaceRouteTargetSlug();
  const router = useRouter();
  const { createSession, archiveSession, updateSessionTitle } = useSessionActions();

  const mainBrainSession = useAtomValue(resolvedMainBrainSessionAtom);

  const createFreshMainBrainSession = useCallback(async () => {
    if (!runtime || !workspaceSlug || !user?.id) {
      toast.error('工作区尚未就绪，请稍后再试');
      return null;
    }

    const agentConfig = selectMainBrainAgentConfig(allAgentConfigs, localMachineId);
    if (!agentConfig) {
      toast.error('未找到可用的 Mac mini Claude Code 配置，请先检查设备连接与 Agent 配置');
      return null;
    }

    const targetMachineId = agentConfig.machineId ?? localMachineId;
    if (!targetMachineId) {
      toast.error('未检测到可用的运行设备');
      return null;
    }

    const candidateRootPaths = getMainBrainCandidateRootPaths(targetMachineId);
    let localProjectId: LocalProjectId | undefined;
    for (const rootPath of candidateRootPaths) {
      try {
        const added = await prepareAndWriteLocalProject({
          runtime,
          machineId: targetMachineId,
          rootPath,
          timeoutMessage: `连接设备超时，无法初始化主脑目录 ${rootPath}`,
        });
        localProjectId = added.localProjectId;
        break;
      } catch (error) {
        console.warn(
          `[main-brain] Failed to prepare ${rootPath} local project, trying fallback:`,
          error
        );
      }
    }
    if (!localProjectId) {
      toast.warning(`未能绑定 ${candidateRootPaths[0]} 目录，已改为普通目录创建主脑会话`);
    }

    const { sessionId } = await createSession({
      machineId: targetMachineId,
      userId: user.id,
      cliType: agentConfig.cliType,
      agentType: agentConfig.agentType,
      ...(agentConfig.customAcp ? { customAcp: agentConfig.customAcp } : {}),
      ...(agentConfig.runtimeOverrides ? { runtimeOverrides: agentConfig.runtimeOverrides } : {}),
      agentConfigId: agentConfig.id,
      ...(agentConfig.env ? { env: agentConfig.env } : {}),
      ...(localProjectId ? { project: { kind: 'local', localProjectId } } : {}),
      title: MAIN_BRAIN_TITLE,
      titleSource: 'user',
    });

    setSavedSessionId(sessionId);
    void router.navigate({
      to: '/$workspaceName/sessions/$sessionId',
      params: { workspaceName: workspaceSlug, sessionId },
    });

    const isClaudeOnMini =
      agentConfig.machineId === MAIN_BRAIN_PREFERRED_MACHINE_ID && isClaudeAgentConfig(agentConfig);
    if (!isClaudeOnMini) {
      toast.info(`未检测到 Mac mini Claude Code，主脑暂用 ${agentConfig.name}`);
    }

    return sessionId;
  }, [
    allAgentConfigs,
    createSession,
    localMachineId,
    router,
    runtime,
    setSavedSessionId,
    user?.id,
    workspaceSlug,
  ]);

  const openMainBrain = useCallback(async () => {
    if (mainBrainSession && workspaceSlug) {
      if (savedSessionId !== mainBrainSession.id) {
        setSavedSessionId(mainBrainSession.id);
      }
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: mainBrainSession.id },
      });
      return mainBrainSession.id;
    }

    if (isBusy) return null;
    setIsBusy(true);
    try {
      return await createFreshMainBrainSession();
    } catch (error) {
      console.error('[main-brain] Failed to open main brain session:', error);
      toast.error(error instanceof Error ? error.message : '打开主脑会话失败');
      return null;
    } finally {
      setIsBusy(false);
    }
  }, [
    createFreshMainBrainSession,
    isBusy,
    mainBrainSession,
    router,
    savedSessionId,
    setIsBusy,
    setSavedSessionId,
    workspaceSlug,
  ]);

  const resetMainBrain = useCallback(async () => {
    if (isBusy) return;
    setIsBusy(true);
    try {
      if (mainBrainSession) {
        await updateSessionTitle(mainBrainSession.id, formatMainBrainArchiveTitle()).catch(
          () => undefined
        );
        await archiveSession(mainBrainSession.id);
      }
      const nextSessionId = await createFreshMainBrainSession();
      if (nextSessionId) {
        toast.success('已归档上一轮主脑会话并开启新轮');
      }
    } catch (error) {
      console.error('[main-brain] Failed to reset main brain session:', error);
      toast.error(error instanceof Error ? error.message : '重置主脑会话失败');
    } finally {
      setIsBusy(false);
    }
  }, [
    archiveSession,
    createFreshMainBrainSession,
    isBusy,
    mainBrainSession,
    setIsBusy,
    updateSessionTitle,
  ]);

  return {
    mainBrainSession,
    savedSessionId,
    isBusy,
    openMainBrain,
    resetMainBrain,
  };
}
