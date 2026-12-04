import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, CircleDashed, Loader2, X } from 'lucide-react';
import type { MessageContent } from '@lody/shared';
import { cn } from '@/lib/utils';

/**
 * Renders the subagent/background tasks a turn spawned as a single grouped
 * panel, instead of leaking each lifecycle event into the inline transcript.
 *
 * Tasks are persisted as first-class `subagent_task` history items (merged by
 * `taskId`); this panel is a pure view-layer aggregation — it reads those items
 * off the assistant entry and never mutates persisted history.
 *
 * The header is a one-line count. Running and failed rows stay visible; finished
 * rows stay behind one toggle. The active list scrolls inside 12rem.
 */

export type SubagentTask = Extract<MessageContent, { type: 'subagent_task' }>;

const isRunning = (task: SubagentTask): boolean =>
  task.status === 'in_progress' || task.status === 'pending';

/**
 * Extract subagent tasks from an assistant entry's items, in first-seen order,
 * deduped by taskId. Ambient/housekeeping tasks (`skipTranscript`) are omitted
 * from the inline panel per the SDK's guidance.
 */
export const collectSubagentTasks = (items: readonly MessageContent[]): SubagentTask[] => {
  const byId = new Map<string, SubagentTask>();
  for (const item of items) {
    if (item.type !== 'subagent_task' || item.skipTranscript) continue;
    byId.set(item.taskId, item);
  }
  return [...byId.values()];
};

const formatUsage = (usage: SubagentTask['usage']): string | null => {
  if (!usage) return null;
  const parts: string[] = [];
  if (typeof usage.totalTokens === 'number') {
    parts.push(
      usage.totalTokens >= 1000
        ? `${(usage.totalTokens / 1000).toFixed(1)}k tokens`
        : `${usage.totalTokens} tokens`
    );
  }
  if (typeof usage.toolUses === 'number') {
    parts.push(`${usage.toolUses} ${usage.toolUses === 1 ? 'tool' : 'tools'}`);
  }
  return parts.length ? parts.join(' · ') : null;
};

const namedActor = (task: SubagentTask): string =>
  (task.actor || task.subagentType || task.workflowName || '').trim();

const StatusIcon = ({ task }: { task: SubagentTask }) => {
  if (task.status === 'completed') {
    return <Check className="h-3.5 w-3.5 flex-none shrink-0 text-status-success" />;
  }
  if (task.status === 'failed') {
    return <X className="h-3.5 w-3.5 flex-none shrink-0 text-status-danger" />;
  }
  if (task.status === 'pending') {
    return <CircleDashed className="h-3.5 w-3.5 flex-none shrink-0 text-muted-foreground" />;
  }
  return <Loader2 className="h-3.5 w-3.5 flex-none shrink-0 animate-spin text-muted-foreground" />;
};

const SubagentTaskRow = ({ task }: { task: SubagentTask }) => {
  const { t } = useTranslation();
  const rawActor = namedActor(task);
  const normalizedActor = rawActor.toLowerCase();
  const taskType = task.taskType?.trim().toLowerCase() ?? '';
  const actor =
    taskType === 'local_bash' || normalizedActor === 'local_bash'
      ? t('sessions.subagentTasks.bashActor', 'Command')
      : normalizedActor === 'claude task'
        ? t('sessions.subagentTasks.subagentActor', 'Subagent')
        : rawActor || t('sessions.subagentTasks.defaultActor', 'Task');

  // A summary that just wraps the description (the synthesized background-command
  // "…description… completed" text) is noise next to the description column — drop it.
  const description = task.description?.trim();
  const summary = task.summary?.trim();
  const meaningfulSummary =
    summary && (!description || !summary.includes(description)) ? summary : undefined;

  let action: string | null;
  if (task.status === 'failed') {
    action = task.error || t('sessions.subagentTasks.failed', 'Failed');
  } else if (task.status === 'completed') {
    action = meaningfulSummary || t('sessions.subagentTasks.done', 'Done');
  } else if (task.lastToolName) {
    action = t('sessions.subagentTasks.runningTool', 'Running {{tool}}', {
      tool: task.lastToolName,
    });
  } else {
    action = meaningfulSummary || t('sessions.subagentTasks.working', 'Working…');
  }

  const usageLabel = task.status === 'completed' ? formatUsage(task.usage) : null;

  return (
    <div>
      <div className="flex h-8 min-w-0 items-center gap-1.5 text-[13px] leading-tight">
        <StatusIcon task={task} />
        <span data-testid="subagent-task-actor" className="shrink-0 font-medium text-foreground">
          {actor}
        </span>
        {task.description ? (
          <>
            <span className="shrink-0 text-muted-foreground/60">·</span>
            <span
              data-testid="subagent-task-description"
              className="min-w-[14em] flex-1 basis-0 truncate text-muted-foreground"
              title={task.description}
            >
              {task.description}
            </span>
          </>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {action ? (
          <span
            className={cn(
              'min-w-0 max-w-10 shrink basis-0 truncate text-xs',
              task.status === 'failed' ? 'text-status-danger' : 'text-muted-foreground'
            )}
            title={action}
          >
            {action}
          </span>
        ) : null}
      </div>
      {usageLabel ? (
        <span className="pl-5 text-[11px] font-mono tabular-nums text-muted-foreground/70">
          {usageLabel}
        </span>
      ) : null}
    </div>
  );
};

const TaskList = ({ tasks }: { tasks: readonly SubagentTask[] }) => (
  <div>
    {tasks.map((task) => (
      <SubagentTaskRow key={task.taskId} task={task} />
    ))}
  </div>
);

export const SubagentTaskPanel = ({ tasks }: { tasks: readonly SubagentTask[] }) => {
  const { t } = useTranslation();
  const runningCount = tasks.filter(isRunning).length;
  const failedCount = tasks.filter((task) => task.status === 'failed').length;
  const completedTasks = tasks.filter((task) => task.status === 'completed');
  const activeTasks = tasks.filter((task) => task.status !== 'completed');
  const settled = runningCount === 0;
  const [completedOpen, setCompletedOpen] = useState(false);

  if (tasks.length === 0) return null;

  const headerLabel = settled
    ? failedCount > 0 && completedTasks.length > 0
      ? t('sessions.subagentTasks.summaryFinishedMixed', {
          completed: completedTasks.length,
          failed: failedCount,
        })
      : failedCount > 0
        ? t('sessions.subagentTasks.summaryFinishedFailed', { failed: failedCount })
        : t('sessions.subagentTasks.summaryFinishedSuccess', {
            completed: completedTasks.length,
          })
    : t('sessions.subagentTasks.summaryRunning', {
        total: tasks.length,
        running: runningCount,
        failed: failedCount,
        completed: completedTasks.length,
      });

  const tone = !settled ? null : failedCount > 0 ? 'warning' : 'success';

  return (
    <div className="rounded-xl border border-border/60 bg-card/40 px-2 py-1.5">
      <div className="flex w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-muted-foreground">
        {tone === 'success' ? (
          <Check className="h-3.5 w-3.5 flex-none shrink-0 text-status-success" />
        ) : tone === 'warning' ? (
          <X className="h-3.5 w-3.5 flex-none shrink-0 text-status-warning" />
        ) : (
          <Loader2 className="h-3.5 w-3.5 flex-none shrink-0 animate-spin" />
        )}
        <span
          data-testid="subagent-task-summary"
          className={cn(
            'min-w-0 flex-1 truncate text-[13px] font-medium',
            tone === 'success' && 'text-status-success',
            tone === 'warning' && 'text-status-warning'
          )}
        >
          {headerLabel}
        </span>
      </div>
      {activeTasks.length > 0 ? (
        <div
          data-testid="subagent-task-active-list"
          className="scrollbar-pro mt-0.5 overflow-y-auto pl-1 pr-1"
          style={{ maxHeight: 'min(12rem, 10rem)' }}
        >
          <TaskList tasks={activeTasks} />
        </div>
      ) : null}
      {completedTasks.length > 0 ? (
        <>
          <button
            type="button"
            className="group flex w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-[13px] text-muted-foreground transition-colors hover:text-foreground"
            aria-expanded={completedOpen}
            onClick={() => setCompletedOpen((prev) => !prev)}
          >
            <ChevronRight
              className={cn(
                'h-3.5 w-3.5 flex-none shrink-0 opacity-70 transition-transform duration-200 group-hover:opacity-100',
                completedOpen ? 'rotate-90' : ''
              )}
            />
            <span className="min-w-0 flex-1 truncate font-medium">
              {t('sessions.subagentTasks.completedToggle', { n: completedTasks.length })}
            </span>
          </button>
          {completedOpen ? (
            <div className="pl-1 pr-1">
              <TaskList tasks={completedTasks} />
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
};
