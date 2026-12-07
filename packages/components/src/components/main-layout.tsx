import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { bugReportDialogOpenAtom } from '@/atoms/bug-report';
import { settingsDialogOpenAtom, tasksFeatureEnabledAtom } from '@/atoms/settings';
import { taskQuickAddOpenAtom } from '@/atoms/tasks';
import { useIsMobile } from '../hooks/use-mobile';
import { useTaskIndexSync } from '../hooks/use-task-index';
import { MobileWorkspaceLayout } from './mobile/mobile-workspace-layout';
import { JoinCommunityDialogContainer } from './settings/join-community-dialog-container';
import { StuckConnectionBannerContainer } from './stuck-connection-banner';
export {
  getMobileMainLayoutContentClassName,
  getMobileMainLayoutRootClassName,
} from './workspace-layout-utils';

const BugReportDialogContainer = lazy(() =>
  import('./bug-report/bug-report-dialog-container').then(({ BugReportDialogContainer }) => ({
    default: BugReportDialogContainer,
  }))
);
const TaskQuickAddDialogContainer = lazy(() =>
  import('./tasks/task-quick-add-dialog-container').then(({ TaskQuickAddDialogContainer }) => ({
    default: TaskQuickAddDialogContainer,
  }))
);
const TaskStatusWatcher = lazy(() =>
  import('./tasks/task-status-watcher').then(({ TaskStatusWatcher }) => ({
    default: TaskStatusWatcher,
  }))
);

const DesktopSettingsModal = lazy(() =>
  import('./settings/desktop-settings-modal').then((module) => ({
    default: module.DesktopSettingsModal,
  }))
);
const WebWorkspaceLayout = lazy(() =>
  import('./web-workspace-layout').then((module) => ({ default: module.WebWorkspaceLayout }))
);

export function WorkspaceRuntimeShell({
  children,
  workspaceReady = true,
}: {
  children: ReactNode;
  workspaceReady?: boolean;
}) {
  const isMobile = useIsMobile();
  if (isMobile) {
    return (
      <MobileWorkspaceLayout workspaceReady={workspaceReady}>{children}</MobileWorkspaceLayout>
    );
  }

  return <WebWorkspaceLayout>{children}</WebWorkspaceLayout>;
}

/** Keeps the workspace task index live for the sidebar count and the Tasks page. */
function TaskIndexSync() {
  useTaskIndexSync();
  return null;
}

export function MainLayout({
  children,
  workspaceReady = true,
}: {
  children: ReactNode;
  /**
   * Keeps the navigation shell mounted while a new workspace scope converges,
   * without starting workspace-owned background work or mobile content stacks.
   */
  workspaceReady?: boolean;
}) {
  // Behind the beta gate none of this mounts: no index subscription, no status
  // watcher, no quick-add dialog listening for its open atom.
  const tasksEnabled = useAtomValue(tasksFeatureEnabledAtom);
  const settingsOpen = useAtomValue(settingsDialogOpenAtom);
  const bugReportOpen = useAtomValue(bugReportDialogOpenAtom);
  const quickAddOpen = useAtomValue(taskQuickAddOpenAtom);
  const [bugReportOpened, setBugReportOpened] = useState(bugReportOpen);
  const [quickAddOpened, setQuickAddOpened] = useState(quickAddOpen);
  useEffect(() => {
    if (bugReportOpen) setBugReportOpened(true);
  }, [bugReportOpen]);
  useEffect(() => {
    if (quickAddOpen) setQuickAddOpened(true);
  }, [quickAddOpen]);

  return (
    <WorkspaceRuntimeShell workspaceReady={workspaceReady}>
      {children}
      {tasksEnabled && workspaceReady ? (
        <>
          <TaskIndexSync />
          <Suspense fallback={null}>
            <TaskStatusWatcher />
            {quickAddOpen || quickAddOpened ? <TaskQuickAddDialogContainer /> : null}
          </Suspense>
        </>
      ) : null}
      {workspaceReady && (bugReportOpen || bugReportOpened) ? (
        <Suspense fallback={null}>
          <BugReportDialogContainer />
        </Suspense>
      ) : null}
      <JoinCommunityDialogContainer />
      <StuckConnectionBannerContainer />
      {workspaceReady && settingsOpen ? (
        <Suspense fallback={null}>
          <DesktopSettingsModal />
        </Suspense>
      ) : null}
    </WorkspaceRuntimeShell>
  );
}
