import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Bot,
  Check,
  CircleHelp,
  Clock,
  CornerUpLeft,
  Loader2,
  SquareTerminal,
  X,
} from 'lucide-react';
import type { SessionId } from '@lody/shared';
import { useSessionDoc } from '@/hooks/use-session-doc';
import {
  backgroundTaskDurationMs,
  collectBackgroundTasks,
  formatBackgroundTaskDuration,
  requestScrollToHistory,
  type BackgroundTask,
  type BackgroundTaskHistoryEntry,
} from '@/lib/background-tasks';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { ScrollArea } from '@/ui/scroll-area';

/**
 * Side panel listing the current session's background work (backgrounded shell
 * commands, subagent dispatches) pulled from already-synced history. Pure view;
 * see `lib/background-tasks.ts` for which items count and how status is judged.
 */
export function BackgroundTasksPanel({
  sessionId,
  onJumpToHistory,
  onOpenSession,
  className,
}: {
  sessionId: SessionId;
  /** Called after the jump request fires (mobile closes its drawer here). */
  onJumpToHistory?: (historyId: string) => void;
  /** Open the child session named by the task's Claude ACP metadata. */
  onOpenSession?: (sessionId: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const { doc } = useSessionDoc(sessionId);
  const history = doc.history as unknown as readonly BackgroundTaskHistoryEntry[] | undefined;
  const tasks = useMemo(() => collectBackgroundTasks(history ?? []), [history]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const hasRunning = tasks.some((task) => task.status === 'running');
  const nowMs = useNow(hasRunning);

  useEffect(() => setSelectedId(null), [sessionId]);

  const selected = selectedId ? tasks.find((task) => task.id === selectedId) : undefined;
  const running = tasks.filter((task) => task.status === 'running');
  const finished = tasks.filter((task) => task.status !== 'running');

  const jump = (historyId: string) => {
    requestScrollToHistory({ sessionId, historyId });
    onJumpToHistory?.(historyId);
  };

  const openTask = (task: BackgroundTask) => {
    if (task.sessionId && onOpenSession) {
      onOpenSession(task.sessionId);
      return;
    }
    setSelectedId(task.id);
  };

  if (selected) {
    return (
      <BackgroundTaskDetail
        task={selected}
        nowMs={nowMs}
        onBack={() => setSelectedId(null)}
        onJump={() => jump(selected.historyId)}
        className={className}
      />
    );
  }

  return (
    <ScrollArea className={cn('h-full', className)}>
      <div className="flex flex-col gap-4 p-3" data-testid="background-tasks-panel">
        {tasks.length === 0 ? (
          <div className="px-2 py-10 text-center text-sm text-muted-foreground">
            {t('sessions.backgroundTasks.empty', 'No background tasks in this conversation yet.')}
          </div>
        ) : null}
        {running.length > 0 ? (
          <TaskGroup
            title={t('sessions.backgroundTasks.groupRunning', 'Running ({{count}})', {
              count: running.length,
            })}
          >
            {running.map((task) => (
              <TaskRow key={task.id} task={task} nowMs={nowMs} onOpen={() => openTask(task)} />
            ))}
          </TaskGroup>
        ) : null}
        {finished.length > 0 ? (
          <TaskGroup
            title={t('sessions.backgroundTasks.groupFinished', 'Finished ({{count}})', {
              count: finished.length,
            })}
          >
            {finished.map((task) => (
              <TaskRow key={task.id} task={task} nowMs={nowMs} onOpen={() => openTask(task)} />
            ))}
          </TaskGroup>
        ) : null}
      </div>
    </ScrollArea>
  );
}

function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

function TaskGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="px-1 text-xs font-medium text-muted-foreground">{title}</h3>
      <div className="flex flex-col">{children}</div>
    </section>
  );
}

function StatusIcon({ status }: { status: BackgroundTask['status'] }) {
  switch (status) {
    case 'running':
      return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />;
    case 'completed':
      return <Check className="h-3.5 w-3.5 shrink-0 text-status-success" />;
    case 'failed':
      return <X className="h-3.5 w-3.5 shrink-0 text-status-danger" />;
    case 'unknown':
      return <CircleHelp className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />;
  }
}

function KindIcon({ kind }: { kind: BackgroundTask['kind'] }) {
  if (kind === 'shell') return <SquareTerminal className="h-3.5 w-3.5 shrink-0 opacity-60" />;
  if (kind === 'scheduled') return <Clock className="h-3.5 w-3.5 shrink-0 opacity-60" />;
  return <Bot className="h-3.5 w-3.5 shrink-0 opacity-60" />;
}

function useStatusLabel() {
  const { t } = useTranslation();
  return (status: BackgroundTask['status']) =>
    status === 'running'
      ? t('sessions.backgroundTasks.status.running', 'Running')
      : status === 'completed'
        ? t('sessions.backgroundTasks.status.completed', 'Completed')
        : status === 'failed'
          ? t('sessions.backgroundTasks.status.failed', 'Failed')
          : t('sessions.backgroundTasks.status.unknown', 'Unknown');
}

function formatClock(ms: number | undefined): string {
  if (ms === undefined) return '—';
  const date = new Date(ms);
  const sameDay = new Date().toDateString() === date.toDateString();
  return date.toLocaleString(undefined, {
    ...(sameDay ? {} : { month: '2-digit', day: '2-digit' }),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function TaskRow({
  task,
  nowMs,
  onOpen,
}: {
  task: BackgroundTask;
  nowMs: number;
  onOpen: () => void;
}) {
  const statusLabel = useStatusLabel();
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-hover hover:text-hover-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <div className="flex min-w-0 items-center gap-1.5 text-[13px] leading-tight">
        <StatusIcon status={task.status} />
        <KindIcon kind={task.kind} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={task.name}>
          {task.name}
        </span>
      </div>
      <div className="flex items-center gap-2 pl-10 text-[11px] tabular-nums text-muted-foreground">
        <span className={cn(task.status === 'failed' && 'text-status-danger')}>
          {statusLabel(task.status)}
        </span>
        <span>{formatClock(task.startedAtMs)}</span>
        <span>{formatBackgroundTaskDuration(backgroundTaskDurationMs(task, nowMs))}</span>
      </div>
    </button>
  );
}

function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      <div className="text-[13px] text-foreground">{children}</div>
    </div>
  );
}

function BackgroundTaskDetail({
  task,
  nowMs,
  onBack,
  onJump,
  className,
}: {
  task: BackgroundTask;
  nowMs: number;
  onBack: () => void;
  onJump: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const statusLabel = useStatusLabel();
  const kindLabel =
    task.kind === 'shell'
      ? t('sessions.backgroundTasks.kind.shell', 'Background command')
      : task.kind === 'scheduled'
        ? t('sessions.backgroundTasks.kind.scheduled', 'Scheduled task')
        : t('sessions.backgroundTasks.kind.subagent', 'Subagent');
  const usageParts: string[] = [];
  if (task.usage?.totalTokens !== undefined) usageParts.push(`${task.usage.totalTokens} tokens`);
  if (task.usage?.toolUses !== undefined) usageParts.push(`${task.usage.toolUses} tools`);
  const body = task.command ?? task.prompt;

  return (
    <div
      className={cn('flex h-full min-h-0 flex-col', className)}
      data-testid="background-task-detail"
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border/45 px-2 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={onBack}
          aria-label={t('common.back', 'Back')}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <StatusIcon status={task.status} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={task.name}>
          {task.name}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-xs"
          onClick={onJump}
        >
          <CornerUpLeft className="h-3.5 w-3.5" />
          {t('sessions.backgroundTasks.jump', 'Jump to message')}
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-3 p-3">
          <div className="grid grid-cols-2 gap-3">
            <DetailField label={t('sessions.backgroundTasks.field.status', 'Status')}>
              {statusLabel(task.status)}
              {task.rawStatus && task.rawStatus !== task.status ? (
                <span className="text-muted-foreground"> ({task.rawStatus})</span>
              ) : null}
            </DetailField>
            <DetailField label={t('sessions.backgroundTasks.field.kind', 'Type')}>
              {kindLabel}
              {task.actor ? <span className="text-muted-foreground"> · {task.actor}</span> : null}
            </DetailField>
            <DetailField label={t('sessions.backgroundTasks.field.started', 'Started')}>
              <span className="tabular-nums">{formatClock(task.startedAtMs)}</span>
            </DetailField>
            <DetailField label={t('sessions.backgroundTasks.field.ended', 'Ended')}>
              <span className="tabular-nums">{formatClock(task.endedAtMs)}</span>
            </DetailField>
            <DetailField label={t('sessions.backgroundTasks.field.duration', 'Duration')}>
              <span className="tabular-nums">
                {formatBackgroundTaskDuration(backgroundTaskDurationMs(task, nowMs))}
              </span>
            </DetailField>
            <DetailField label={t('sessions.backgroundTasks.field.usage', 'Usage')}>
              <span className="tabular-nums">
                {usageParts.length ? usageParts.join(' · ') : '—'}
              </span>
            </DetailField>
          </div>
          {body ? (
            <DetailField
              label={
                task.command
                  ? t('sessions.backgroundTasks.field.command', 'Command')
                  : t('sessions.backgroundTasks.field.prompt', 'Task')
              }
            >
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono text-xs">
                {body}
              </pre>
            </DetailField>
          ) : null}
          {task.description && task.description !== body ? (
            <DetailField label={t('sessions.backgroundTasks.field.description', 'Description')}>
              {task.description}
            </DetailField>
          ) : null}
          {task.summary ? (
            <DetailField label={t('sessions.backgroundTasks.field.summary', 'Summary')}>
              <div className="whitespace-pre-wrap break-words">{task.summary}</div>
            </DetailField>
          ) : null}
          {task.error ? (
            <DetailField label={t('sessions.backgroundTasks.field.error', 'Error')}>
              <div className="whitespace-pre-wrap break-words text-status-danger">{task.error}</div>
            </DetailField>
          ) : null}
          {task.status === 'unknown' ? (
            <div className="text-xs text-muted-foreground">
              {t(
                'sessions.backgroundTasks.unknownHint',
                'The agent did not report this task finishing, so its final state is unknown.'
              )}
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
