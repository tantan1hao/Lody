import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { SidebarSectionHeader } from './sidebar-row-shared';
import { resolveBrainOwnerSession, type BrainTask } from './jiangong/brain-tasks';
import { preloadSessionDetail } from './sessions/session-detail-preload';

/**
 * 侧栏「要你处理 / 在跑」两组里的主脑台账行。主脑泳道是唯一来源：有 fresh
 * 台账时这两组只放主脑的等长官 / 进行中，旧流程卡不再算进来。行本身不是
 * 会话：等长官问答、主脑自己的任务和没有 Lody 会话的任务进主脑。
 */
export function SidebarBrainTaskSection({
  label,
  group,
  tasks,
  hasSession,
  hasUnread,
  onOpenSession,
  onOpenMainBrain,
  isMobile,
}: {
  label: string;
  group: 'attention' | 'running';
  tasks: BrainTask[];
  hasSession: (sessionId: string) => boolean;
  hasUnread?: (task: BrainTask, sessionId: string) => boolean;
  onOpenSession: (sessionId: string, task: BrainTask) => void;
  onOpenMainBrain: (task: BrainTask) => void;
  isMobile: boolean;
}) {
  const { t } = useTranslation();
  useEffect(() => {
    if (tasks.length) preloadSessionDetail({ visible: true });
  }, [tasks.length]);
  return (
    <section aria-label={label} data-sidebar-brain-group={group} className="mb-3 last:mb-0">
      <SidebarSectionHeader label={label} isMobile={isMobile} />
      {tasks.length ? (
        <ul className="flex flex-col gap-px">
          {tasks.map((task) => {
            const owner = task.owner?.trim().toLowerCase();
            const linked =
              task.kind === 'ask' || owner === 'cc' || owner === '主脑'
                ? undefined
                : resolveBrainOwnerSession(task, hasSession);
            return (
              <li key={task.id}>
                <button
                  type="button"
                  data-sidebar-brain-task={task.id}
                  onClick={() => (linked ? onOpenSession(linked, task) : onOpenMainBrain(task))}
                  className={cn(
                    'flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left',
                    'min-h-9 text-sidebar-foreground transition-colors hover:bg-hover',
                    isMobile && 'min-h-11'
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium',
                      group === 'attention'
                        ? 'bg-status-fail/10 text-status-fail'
                        : 'bg-status-running/10 text-status-running'
                    )}
                  >
                    {group === 'attention'
                      ? t('sidebar.workflow.brainWait', '等长官')
                      : t('sidebar.workflow.brainRun', '进行中')}
                  </span>
                  {linked && hasUnread?.(task, linked) ? (
                    <span
                      data-sidebar-unread-dot=""
                      className="h-2 w-2 shrink-0 rounded-full bg-primary"
                    />
                  ) : null}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] leading-tight">{task.title}</span>
                    {(task.deadline || task.note) && (
                      <span className="block truncate text-xs text-sidebar-foreground-muted">
                        {[task.deadline ? `期限 ${task.deadline}` : null, task.note ?? null]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
