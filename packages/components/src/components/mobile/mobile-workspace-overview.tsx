import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useSelfHostedConfig } from '@lody/platform/react';
import { userAtom } from '@/atoms';
import { lodyConnectionUiStateAtom, workspaceMetaReadyAtom } from '@/atoms/control-connection';
import { mobileSyncPhaseAtom } from '@/atoms/mobile-sync-indicator';
import { tasksFeatureEnabledAtom } from '@/atoms/settings';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { resolveWorkspaceIdentityLogo } from '@/lib/workspace-identity';
import {
  loadChatLanding,
  loadDocumentMirrors,
  loadMachineRpc,
  loadMobileChatList,
  loadSessionDetail,
  loadTasksWorkspace,
} from '@/lib/workspace-deferred-modules';
import { MobileHomeDashboard } from './mobile-home-dashboard';
import { MobileHomeScreen, type MobileHomeViewSelection } from './mobile-home-screen';
import { useMobileHomeBrain } from './use-mobile-home-brain';

export function MobileWorkspaceOverview({
  workspaceSlug,
  onOpenTab,
  pendingTab,
}: {
  workspaceSlug: string;
  onOpenTab: (selection: MobileHomeViewSelection) => void;
  pendingTab?: MobileHomeViewSelection['tab'];
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const workspace = useSelfHostedConfig()?.workspace;
  const user = useAtomValue(userAtom);
  const connectionUiState = useAtomValue(lodyConnectionUiStateAtom);
  const syncPhase = useAtomValue(mobileSyncPhaseAtom);
  const showTasksTab = useAtomValue(tasksFeatureEnabledAtom);
  const metaReady = useAtomValue(workspaceMetaReadyAtom);
  const [contentReady, setContentReady] = useState(false);
  const [prefetchReady, setPrefetchReady] = useState(false);
  useEffect(() => {
    if (!metaReady || !contentReady || prefetchReady) return;
    let cancelled = false;
    let frame = 0;
    let idle = 0;
    const load = () => {
      if (cancelled) return;
      void Promise.all([
        loadChatLanding(),
        loadMobileChatList(),
        loadMachineRpc(),
        loadDocumentMirrors(),
        loadSessionDetail(),
        ...(showTasksTab ? [loadTasksWorkspace()] : []),
      ]).then(
        () => {
          if (!cancelled) setPrefetchReady(true);
        },
        () => {
          /* On-demand callers still receive errors and may retry. */
        }
      );
    };
    void (async () => {
      const icon = document.querySelector<HTMLImageElement>('[data-workspace-identity] > img');
      await icon?.decode().catch(() => undefined);
      if (cancelled) return;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          idle =
            typeof requestIdleCallback === 'function'
              ? requestIdleCallback(load)
              : window.setTimeout(load);
        });
      });
    })();
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idle);
      else clearTimeout(idle);
    };
  }, [contentReady, metaReady, prefetchReady, showTasksTab]);
  const { sessions } = useVisibleSessionMetas({ includeBackgroundMeta: false });
  const { addSessionHistory, recordComposerSend } = useSessionActions();
  const { openChat, handToBrain } = useMobileHomeBrain({
    workspaceSlug,
    sessions,
    userId: user?.id,
    addSessionHistory,
    recordComposerSend,
  });
  const [command, setCommand] = useState('');
  const params = { workspaceName: workspaceSlug };

  return (
    <MobileHomeScreen
      startOnHome
      overviewOnly
      actionOverview={
        <MobileHomeDashboard onHandToBrain={handToBrain} onContentReady={setContentReady} />
      }
      pendingTab={pendingTab}
      prefetchReady={prefetchReady}
      quickCompose={{
        value: command,
        onChange: setCommand,
        disabled: false,
        onSubmit: (text) => {
          if (handToBrain(text, true)) setCommand('');
        },
      }}
      workspace={{
        id: workspace?.id ?? workspaceSlug,
        name: workspace?.name ?? workspaceSlug,
        avatarUrl: resolveWorkspaceIdentityLogo(undefined, false),
      }}
      selectedTab="chat"
      machines={[]}
      localProjects={[]}
      githubRepositories={[]}
      chats={[]}
      connectionUiState={connectionUiState}
      syncPhase={syncPhase}
      showTasksTab={showTasksTab}
      labels={{
        chatTab: t('chat.contextSwitch.chat', 'Chat'),
        projectsTab: t('chat.contextSwitch.projects', '项目'),
        tasksTab: t('tasks.title', 'Tasks'),
        settingsTab: t('settings.title', 'Settings'),
        archiveOpenLabel: t('chat.mobileHome.archiveOpenLabel', '归档'),
        searchAriaLabel: t('common.search', '搜索'),
        clearSearchAriaLabel: t('common.clear', '清空'),
        searchPlaceholder: t('chat.mobileHome.searchPlaceholderChat', 'Search conversations'),
        connectionBanner: {
          loading: t('chat.mobileHome.connectionBanner.loading', '连接中…'),
          reconnecting: t('chat.mobileHome.connectionBanner.reconnecting', '正在重连…'),
          offline: t('chat.mobileHome.connectionBanner.offline', '离线'),
          recovered: t('chat.mobileHome.connectionBanner.recovered', '已连接'),
          refreshing: t('chat.mobileHome.connectionBanner.refreshing', '刷新中…'),
        },
      }}
      onOpenChatTab={openChat}
      onTabSelect={(tab, query) => onOpenTab({ tab, query, command })}
      onArchiveOpen={() => void navigate({ to: '/$workspaceName/archive', params })}
      onJiangongOpen={() => void navigate({ to: '/$workspaceName/jiangong', params })}
      onSettingsOpen={() => void navigate({ to: '/$workspaceName/settings', params })}
      onAboutOpen={() => void navigate({ to: '/$workspaceName/settings/about', params })}
    />
  );
}
