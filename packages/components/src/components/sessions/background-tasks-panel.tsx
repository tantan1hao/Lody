import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  Bot,
  Check,
  ChevronRight,
  CircleHelp,
  Clock,
  CornerUpLeft,
  Loader2,
  Square,
  SquareTerminal,
  X,
} from 'lucide-react';
import {
  getSessionRoomId,
  parseClaudeBackgroundTaskResult,
  type BackgroundTaskControlResponse,
  type SessionId,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  recentBackgroundTaskSteps,
  useBackgroundTaskOutput,
  useNativeBackgroundTaskOutput,
  type RequestBackgroundTaskOutputFile,
  type RequestTaskControl,
} from './use-background-task-output';
import { useSessionDoc } from '@/hooks/use-session-doc';
import {
  backgroundTaskDurationMs,
  collectBackgroundTasks,
  formatBackgroundTaskDuration,
  requestScrollToHistory,
  type BackgroundTask,
  type BackgroundTaskHistoryEntry,
} from '@/lib/background-tasks';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/ui/alert-dialog';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { ScrollArea } from '@/ui/scroll-area';

const RECENT_MS = 60 * 60 * 1000;
const SHANGHAI_TIME_ZONE = 'Asia/Shanghai';
const shanghaiDayKey = new Intl.DateTimeFormat('en-CA', {
  timeZone: SHANGHAI_TIME_ZONE,
  dateStyle: 'short',
});
const PAGE_SIZE = 25;

/**
 * Side panel listing the current session's background work (backgrounded shell
 * commands, subagent dispatches) pulled from already-synced history. Pure view;
 * see `lib/background-tasks.ts` for which items count and how status is judged.
 */
type BackgroundTasksPanelProps = {
  sessionId: SessionId;
  onJumpToHistory?: (historyId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  className?: string;
};

export function BackgroundTasksPanel(props: BackgroundTasksPanelProps) {
  const { doc } = useSessionDoc(props.sessionId);
  const history = doc.history as unknown as readonly BackgroundTaskHistoryEntry[] | undefined;
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const session = useAtomValue(sessionMetaAtomFamily(getSessionRoomId(props.sessionId)));
  const machineId = session?.machineId;
  const requestOutputFile = useMemo<RequestBackgroundTaskOutputFile | undefined>(
    () =>
      runtime && machineId
        ? (request) =>
            runtime.requestFilePreview(machineId, request, {
              restrictLocalPaths: true,
              timeoutMs: 5000,
            })
        : undefined,
    [machineId, runtime]
  );
  const requestTaskControl = useMemo<RequestTaskControl | undefined>(() => {
    const requestControl = runtime?.requestBackgroundTaskControl;
    return requestControl && machineId
      ? (request) => requestControl(machineId, request)
      : undefined;
  }, [machineId, runtime]);
  return (
    <BackgroundTasksView
      {...props}
      history={history}
      isClaudeSession={session?.agentType === 'claude'}
      requestOutputFile={requestOutputFile}
      requestTaskControl={requestTaskControl}
    />
  );
}

export function BackgroundTasksView({
  sessionId,
  onJumpToHistory,
  onOpenSession,
  className,
  history,
  isClaudeSession = false,
  requestOutputFile,
  requestTaskControl,
}: BackgroundTasksPanelProps & {
  history?: readonly BackgroundTaskHistoryEntry[];
  isClaudeSession?: boolean;
  requestOutputFile?: RequestBackgroundTaskOutputFile;
  requestTaskControl?: RequestTaskControl;
}) {
  const { t, i18n } = useTranslation();
  const [stoppedTimes, setStoppedTimes] = useState(() => new Map<string, number>());
  const tasks = useMemo(
    () =>
      collectBackgroundTasks(history ?? [], (taskId) => stoppedTimes.get(`${sessionId}:${taskId}`)),
    [history, sessionId, stoppedTimes]
  );
  const [selection, setSelection] = useState<{ sessionId: SessionId; taskId: string }>();
  const { nowMs, windowMs } = useTaskClocks(tasks);

  useEffect(() => setSelection(undefined), [sessionId]);

  const selected =
    selection?.sessionId === sessionId
      ? tasks.find((task) => task.id === selection.taskId)
      : undefined;
  const detailRef = useRef<HTMLDivElement>(null);
  // The desktop sidebar can stay mounted when collapsed.
  const isDetailVisible = useCallback(
    () => detailRef.current !== null && !detailRef.current.closest('[aria-hidden="true"]'),
    []
  );
  const nativeOutput = useNativeBackgroundTaskOutput(
    sessionId,
    selected?.nativeTaskId,
    requestTaskControl,
    isDetailVisible
  );
  const { failed, stopped, running, ended, unknown, recent, historyTasks, quickQueries } =
    useMemo(() => {
      const failed: BackgroundTask[] = [];
      const stopped: BackgroundTask[] = [];
      const running: BackgroundTask[] = [];
      const ended: BackgroundTask[] = [];
      const unknown: BackgroundTask[] = [];
      const recent: BackgroundTask[] = [];
      const historyTasks: BackgroundTask[] = [];
      const quickQueries: BackgroundTask[] = [];
      for (const task of tasks) {
        if (task.status === 'failed') failed.push(task);
        else if (task.status === 'stopped') stopped.push(task);
        else if (task.status === 'running') running.push(task);
        else if (task.status === 'ended') ended.push(task);
        else if (task.status === 'unknown') unknown.push(task);
        else if (task.isQuickQuery) quickQueries.push(task);
        else if (
          task.endedAtMs !== undefined &&
          task.endedAtMs >= windowMs - RECENT_MS &&
          task.endedAtMs <= windowMs
        )
          recent.push(task);
        else historyTasks.push(task);
      }
      return { failed, stopped, running, ended, unknown, recent, historyTasks, quickQueries };
    }, [tasks, windowMs]);

  const jump = (historyId: string) => {
    requestScrollToHistory({ sessionId, historyId });
    onJumpToHistory?.(historyId);
  };

  const openTask = (task: BackgroundTask) => {
    if (task.sessionId && onOpenSession) {
      onOpenSession(task.sessionId);
      return;
    }
    setSelection({ sessionId, taskId: task.id });
  };

  const renderTask = (task: BackgroundTask) => (
    <TaskRow
      key={task.id}
      task={task}
      nowMs={nowMs}
      onOpen={() => openTask(task)}
      onShowDetails={
        task.sessionId && onOpenSession
          ? () => setSelection({ sessionId, taskId: task.id })
          : undefined
      }
    />
  );

  if (selected) {
    const ownerSessionId = selected.sessionId;
    return (
      <BackgroundTaskDetail
        key={`${sessionId}:${selected.id}`}
        task={selected}
        sessionId={sessionId}
        requestOutputFile={requestOutputFile}
        requestTaskControl={requestTaskControl}
        nativeOutput={nativeOutput}
        usesNativeOutput={isClaudeSession || Boolean(selected.nativeTaskId || selected.agentId)}
        detailRef={detailRef}
        onStopped={() => {
          const stoppedAt = Date.now();
          setStoppedTimes((times) => new Map(times).set(`${sessionId}:${selected.id}`, stoppedAt));
        }}
        nowMs={nowMs}
        onBack={() => setSelection(undefined)}
        onJump={() => jump(selected.historyId)}
        onFindOwner={
          ownerSessionId && onOpenSession ? () => onOpenSession(ownerSessionId) : undefined
        }
        className={className}
      />
    );
  }

  return (
    <ScrollArea className={cn('h-full', className)}>
      <div key={sessionId} className="flex flex-col gap-4 p-3" data-testid="background-tasks-panel">
        {tasks.length === 0 ? (
          <div className="px-2 py-10 text-center text-sm text-muted-foreground">
            {t('sessions.backgroundTasks.empty', 'No background tasks in this conversation yet.')}
          </div>
        ) : null}
        {failed.length > 0 ? (
          <TaskGroup
            title={t('sessions.backgroundTasks.groupFailed', 'Failed ({{count}})', {
              count: failed.length,
            })}
          >
            {failed.map(renderTask)}
          </TaskGroup>
        ) : null}
        {stopped.length > 0 ? (
          <TaskGroup
            title={t('sessions.backgroundTasks.groupStopped', 'Stopped ({{count}})', {
              count: stopped.length,
            })}
          >
            {stopped.map(renderTask)}
          </TaskGroup>
        ) : null}
        {running.length > 0 ? (
          <TaskGroup
            title={t('sessions.backgroundTasks.groupRunning', 'Running ({{count}})', {
              count: running.length,
            })}
          >
            {running.map(renderTask)}
          </TaskGroup>
        ) : null}
        {ended.length > 0 ? (
          <TaskGroup
            title={t('sessions.backgroundTasks.groupEnded', 'Ended ({{count}})', {
              count: ended.length,
            })}
          >
            {ended.map(renderTask)}
          </TaskGroup>
        ) : null}
        {unknown.length > 0 ? (
          <TaskGroup
            title={t('sessions.backgroundTasks.groupUnknown', 'No completion record ({{count}})', {
              count: unknown.length,
            })}
          >
            {unknown.map(renderTask)}
          </TaskGroup>
        ) : null}
        {recent.length > 0 ? (
          <TaskGroup
            title={t(
              'sessions.backgroundTasks.groupRecent',
              'Finished in the last hour ({{count}})',
              {
                count: recent.length,
              }
            )}
          >
            {recent.map(renderTask)}
          </TaskGroup>
        ) : null}
        {historyTasks.length > 0 ? (
          <TaskDisclosure
            title={t('sessions.backgroundTasks.history', 'History ({{count}})', {
              count: historyTasks.length,
            })}
          >
            <TaskHistory
              tasks={historyTasks}
              renderTask={renderTask}
              locale={toIntlLocaleOrEn(i18n?.resolvedLanguage ?? i18n?.language)}
            />
          </TaskDisclosure>
        ) : null}
        {quickQueries.length > 0 ? (
          <TaskDisclosure
            title={t('sessions.backgroundTasks.quickQueries', '{{count}} more quick queries', {
              count: quickQueries.length,
            })}
          >
            <PagedItems items={quickQueries} renderItem={renderTask} />
          </TaskDisclosure>
        ) : null}
      </div>
    </ScrollArea>
  );
}

function useTaskClocks(tasks: readonly BackgroundTask[]) {
  const [clocks, setClocks] = useState(() => {
    const nowMs = Date.now();
    return { nowMs, windowMs: nowMs };
  });
  useEffect(() => {
    const hasRunning = tasks.some(
      (task) => task.status === 'running' && !task.startIsTurnTime && task.startedAtMs !== undefined
    );
    let timer: number | undefined;
    let nextWindowChange = -Infinity;
    function tick() {
      const current = Date.now();
      const windowChanged = current >= nextWindowChange;
      if (windowChanged) {
        nextWindowChange = Infinity;
        for (const task of tasks) {
          const end = task.endedAtMs;
          if (
            end === undefined ||
            task.status === 'failed' ||
            task.status === 'running' ||
            task.isQuickQuery
          )
            continue;
          const transition = end > current ? Math.ceil(end) : Math.floor(end + RECENT_MS) + 1;
          if (transition > current) nextWindowChange = Math.min(nextWindowChange, transition);
        }
      }
      setClocks((previous) => ({
        nowMs: current,
        windowMs: windowChanged ? current : previous.windowMs,
      }));
      const next = hasRunning ? Math.min(nextWindowChange, current + 1000) : nextWindowChange;
      if (Number.isFinite(next))
        timer = window.setTimeout(tick, Math.min(next - current, RECENT_MS));
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [tasks]);
  return clocks;
}

function TaskGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="px-1 text-xs font-medium text-muted-foreground">{title}</h3>
      <div className="flex flex-col">{children}</div>
    </section>
  );
}

function TaskDisclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40">
        <ChevronRight
          aria-hidden
          className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90"
        />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-1">{children}</CollapsibleContent>
    </Collapsible>
  );
}

function TaskHistory({
  tasks,
  renderTask,
  locale,
}: {
  tasks: readonly BackgroundTask[];
  renderTask: (task: BackgroundTask) => ReactNode;
  locale: string;
}) {
  const { t } = useTranslation();
  const days = useMemo(() => {
    const groups = new Map<string, { key: string; date?: Date; tasks: BackgroundTask[] }>();
    for (const task of tasks) {
      const timestamp = task.endedAtMs ?? task.startedAtMs;
      const candidate = timestamp === undefined ? undefined : new Date(timestamp);
      const date = candidate && Number.isFinite(candidate.getTime()) ? candidate : undefined;
      const key = date ? shanghaiDayKey.format(date) : '';
      const day = groups.get(key) ?? { key, date, tasks: [] };
      day.tasks.push(task);
      groups.set(key, day);
    }
    return [...groups.values()];
  }, [tasks]);
  const format = useMemo(
    () => new Intl.DateTimeFormat(locale, { timeZone: SHANGHAI_TIME_ZONE, dateStyle: 'medium' }),
    [locale]
  );
  return (
    <PagedItems
      items={days}
      renderItem={(day) => (
        <TaskDisclosure
          key={day.key}
          title={t('sessions.backgroundTasks.historyDay', '{{day}} ({{count}})', {
            day: day.date
              ? format.format(day.date)
              : t('sessions.backgroundTasks.unknownDay', 'Unknown date'),
            count: day.tasks.length,
          })}
        >
          <PagedItems items={day.tasks} renderItem={renderTask} />
        </TaskDisclosure>
      )}
    />
  );
}

function PagedItems<Item>({
  items,
  renderItem,
}: {
  items: readonly Item[];
  renderItem: (item: Item) => ReactNode;
}) {
  const { t } = useTranslation();
  const [requestedPage, setPage] = useState(0);
  const pageCount = Math.ceil(items.length / PAGE_SIZE);
  const page = Math.min(requestedPage, Math.max(0, pageCount - 1));
  const start = page * PAGE_SIZE;
  return (
    <>
      {pageCount > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-x-1 px-1 text-xs text-muted-foreground">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            {t('sessions.backgroundTasks.previousPage', 'Previous page')}
          </Button>
          <span aria-live="polite">
            {page + 1} / {pageCount}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={page + 1 === pageCount}
            onClick={() => setPage(page + 1)}
          >
            {t('sessions.backgroundTasks.nextPage', 'Next page')}
          </Button>
        </div>
      ) : null}
      {items.slice(start, start + PAGE_SIZE).map(renderItem)}
    </>
  );
}

function StatusIcon({ status }: { status: BackgroundTask['status'] }) {
  switch (status) {
    case 'running':
      return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />;
    case 'completed':
    case 'ended':
      return <Check className="h-3.5 w-3.5 shrink-0 text-status-success" />;
    case 'failed':
      return <X className="h-3.5 w-3.5 shrink-0 text-status-danger" />;
    case 'stopped':
      return <Square className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />;
    case 'unknown':
      return <CircleHelp className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />;
  }
}

function KindIcon({ kind }: { kind: BackgroundTask['kind'] }) {
  if (kind === 'shell') return <SquareTerminal className="h-3.5 w-3.5 shrink-0 opacity-60" />;
  if (kind === 'scheduled' || kind === 'monitor')
    return <Clock className="h-3.5 w-3.5 shrink-0 opacity-60" />;
  return <Bot className="h-3.5 w-3.5 shrink-0 opacity-60" />;
}

function useKindLabel() {
  const { t } = useTranslation();
  return (kind: BackgroundTask['kind']) =>
    kind === 'shell'
      ? t('sessions.backgroundTasks.kind.shell', 'Background command')
      : kind === 'scheduled'
        ? t('sessions.backgroundTasks.kind.scheduled', 'Scheduled task')
        : kind === 'monitor'
          ? t('sessions.backgroundTasks.kind.monitor', 'Monitor')
          : t('sessions.backgroundTasks.kind.subagent', 'Subagent');
}

function useStatusLabel() {
  const { t } = useTranslation();
  return (status: BackgroundTask['status']) => {
    switch (status) {
      case 'running':
        return t('sessions.backgroundTasks.status.running', 'Running');
      case 'completed':
        return t('sessions.backgroundTasks.status.completed', 'Completed');
      case 'failed':
        return t('sessions.backgroundTasks.status.failed', 'Failed');
      case 'stopped':
        return t('sessions.backgroundTasks.status.stopped', 'Stopped');
      case 'ended':
        return t('sessions.backgroundTasks.status.ended', 'Ended');
      case 'unknown':
        return t('sessions.backgroundTasks.status.unknown', 'No completion record');
    }
  };
}

function formatClock(ms: number | undefined, nowMs: number): string {
  if (ms === undefined) return '—';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '—';
  const sameDay = shanghaiDayKey.format(nowMs) === shanghaiDayKey.format(date);
  return date.toLocaleString(undefined, {
    timeZone: SHANGHAI_TIME_ZONE,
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
  onShowDetails,
}: {
  task: BackgroundTask;
  nowMs: number;
  onOpen: () => void;
  onShowDetails?: () => void;
}) {
  const { t } = useTranslation();
  const statusLabel = useStatusLabel();
  const kindLabel = useKindLabel();
  const duration = backgroundTaskDurationMs(task, nowMs);
  return (
    <div
      data-background-task-row
      data-task-id={task.id}
      data-task-kind={task.kind === 'shell' ? 'command' : task.kind}
      data-task-state={task.status === 'unknown' ? 'no_end_record' : task.status}
      data-task-exit-code={task.exitCode}
      data-task-has-output={Boolean(task.outputFile || task.terminalOutput)}
      data-task-output-file={task.outputFile}
      data-task-name={task.name}
      className={cn(
        'flex min-w-0 items-center gap-1',
        task.status === 'failed' && 'rounded-md bg-status-danger/10'
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-hover hover:text-hover-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <div className="flex min-w-0 items-center gap-1.5 text-[13px] leading-tight">
          <StatusIcon status={task.status} />
          <KindIcon kind={task.kind} />
          <span
            className={cn(
              'min-w-0 flex-1 wrap-anywhere font-medium',
              task.status === 'failed' ? 'text-status-danger' : 'text-foreground'
            )}
            title={task.description ?? task.name}
          >
            {task.name}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-10 text-[11px] tabular-nums text-muted-foreground">
          <span>{kindLabel(task.kind)}</span>
          <span className={cn(task.status === 'failed' && 'text-status-danger')}>
            {statusLabel(task.status)}
            {task.exitCode !== undefined ? ` (exit ${task.exitCode})` : ''}
          </span>
          {task.startedAtMs !== undefined ? (
            <span>
              {task.startIsTurnTime
                ? t('sessions.backgroundTasks.turnStartedAt', 'Turn started {{time}}', {
                    time: formatClock(task.startedAtMs, nowMs),
                  })
                : formatClock(task.startedAtMs, nowMs)}
            </span>
          ) : null}
          {duration !== undefined ? (
            <span data-task-duration>{formatBackgroundTaskDuration(duration)}</span>
          ) : null}
        </div>
        {task.status === 'failed' && task.kind === 'subagent' && task.error ? (
          <div className="pl-10 text-[11px] wrap-anywhere text-status-danger">{task.error}</div>
        ) : null}
      </button>
      {onShowDetails ? (
        <Button type="button" size="sm" variant="ghost" onClick={onShowDetails}>
          {t('sessions.backgroundTasks.details', 'Details')}
        </Button>
      ) : null}
    </div>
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

function withoutClaudeLaunchNotice(text: string | undefined): string | undefined {
  return text
    ?.split(/\r?\n/)
    .filter((line) => {
      const value = line.trim();
      return (
        value !== 'Async agent launched successfully.' &&
        !/^agentId:\s*[\w-]+ \(internal ID\)$/.test(value) &&
        !parseClaudeBackgroundTaskResult(value)
      );
    })
    .join('\n');
}

function BackgroundTaskDetail({
  task,
  sessionId,
  requestOutputFile,
  requestTaskControl,
  nativeOutput,
  usesNativeOutput,
  detailRef,
  onStopped,
  nowMs,
  onBack,
  onJump,
  onFindOwner,
  className,
}: {
  task: BackgroundTask;
  sessionId: SessionId;
  requestOutputFile?: RequestBackgroundTaskOutputFile;
  requestTaskControl?: RequestTaskControl;
  nativeOutput?: { text: string; error?: string };
  usesNativeOutput: boolean;
  detailRef: Ref<HTMLDivElement>;
  onStopped: () => void;
  nowMs: number;
  onBack: () => void;
  onJump: () => void;
  onFindOwner?: () => void;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const [capabilities, setCapabilities] = useState<BackgroundTaskControlResponse>();
  const [pending, setPending] = useState<'stop' | 'send'>();
  const inFlight = useRef(false);
  const [message, setMessage] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'error' | 'status'; text: string }>();
  const running = task.status === 'running';
  const controlTaskId =
    task.nativeTaskId ?? (!task.agentId && task.source === 'lifecycle' ? task.id : undefined);
  const probe = running && controlTaskId ? requestTaskControl : undefined;
  useEffect(() => {
    let active = true;
    setCapabilities(undefined);
    if (probe) {
      void probe({ sessionId, action: 'capabilities' }).then(
        (result) => {
          if (active) setCapabilities(result);
        },
        () => {
          if (active) setCapabilities({ ok: false, error: '' });
        }
      );
    }
    return () => {
      active = false;
    };
  }, [probe, sessionId]);

  const canStop = !!(probe && capabilities?.ok && capabilities.canStop);
  const canSend = !!(probe && capabilities?.ok && capabilities.canSend);
  const checking = probe && !capabilities;
  const runControl = async (action: 'stop' | 'send') => {
    if (!probe || !controlTaskId || inFlight.current) return;
    const text = message.trim();
    if (action === 'stop' ? !canStop : !canSend || !text) return;
    inFlight.current = true;
    setPending(action);
    setFeedback(undefined);
    try {
      const result = await probe(
        action === 'stop'
          ? { action, sessionId, taskId: controlTaskId }
          : { action, sessionId, taskId: controlTaskId, text }
      );
      if (!result.ok) throw new Error(result.error);
      if (action === 'stop') {
        if (result.requested === true) {
          setFeedback({
            type: 'status',
            text: t('sessions.backgroundTasks.stopRequested', 'Stop requested'),
          });
        } else {
          onStopped();
        }
      } else {
        setMessage('');
        setFeedback({
          type: 'status',
          text:
            result.requested === true
              ? t('sessions.backgroundTasks.message.requested', 'Message requested')
              : t('sessions.backgroundTasks.message.sent', 'Sent'),
        });
      }
    } catch (error) {
      setFeedback({
        type: 'error',
        text:
          error instanceof Error && error.message
            ? error.message
            : t(
                'sessions.backgroundTasks.controlFailed',
                'The task command could not be completed.'
              ),
      });
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  };
  const statusLabel = useStatusLabel();
  const kindLabel = useKindLabel();
  const usageParts: string[] = [];
  if (task.usage?.totalTokens !== undefined) usageParts.push(`${task.usage.totalTokens} tokens`);
  if (task.usage?.toolUses !== undefined) usageParts.push(`${task.usage.toolUses} tools`);
  const body = task.command ?? task.prompt;
  const terminal = useRef<HTMLPreElement>(null);
  const followOutput = useRef(true);
  const nativeText = nativeOutput?.text;
  const showSteps = usesNativeOutput && task.kind === 'subagent';
  const steps = useMemo(
    () => (showSteps && nativeText ? recentBackgroundTaskSteps(nativeText) : []),
    [nativeText, showSteps]
  );
  const nativeReadUnavailable = !nativeOutput || nativeOutput.error !== undefined;
  // The native (task-control) channel serves live sessions on machines that still run
  // the task registry. Archived sessions and old machines answer with an error, so the
  // output file is the durable fallback; read it only once the native channel has
  // settled, so a working native read never races the file.
  const nativeUsable =
    usesNativeOutput && task.nativeTaskId !== undefined && requestTaskControl !== undefined;
  const readFile =
    !nativeUsable || (nativeOutput !== undefined && nativeOutput.error !== undefined);
  const file = useBackgroundTaskOutput(
    sessionId,
    readFile ? task.outputFile : undefined,
    running,
    requestOutputFile
  );
  const nativePending = nativeUsable && nativeOutput === undefined;
  const output = useMemo(() => {
    if (usesNativeOutput && nativeText) return showSteps ? undefined : nativeText;
    const syncedText = file?.text || task.terminalOutput;
    const terminalText = usesNativeOutput
      ? nativeReadUnavailable
        ? withoutClaudeLaunchNotice(syncedText)
        : undefined
      : syncedText;
    return terminalText
      ?.replace(/\r?\n$/, '')
      .split(/\r?\n/)
      .slice(-200)
      .join('\n');
  }, [
    file?.text,
    nativeReadUnavailable,
    nativeText,
    showSteps,
    task.terminalOutput,
    usesNativeOutput,
  ]);

  useEffect(() => {
    const element = terminal.current;
    if (element && followOutput.current) element.scrollTop = element.scrollHeight;
  }, [output]);

  return (
    <div
      ref={detailRef}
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
          {onFindOwner ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="self-start"
              onClick={onFindOwner}
            >
              {t(
                'sessions.backgroundTasks.findOwner',
                (i18n?.resolvedLanguage ?? i18n?.language)?.startsWith('zh')
                  ? '找负责人'
                  : 'Find owner'
              )}
            </Button>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <DetailField label={t('sessions.backgroundTasks.field.status', 'Status')}>
              {statusLabel(task.status)}
              {task.exitCode !== undefined ? ` (exit ${task.exitCode})` : ''}
              {task.rawStatus && task.rawStatus !== task.status && task.status !== 'ended' ? (
                <span className="text-muted-foreground"> ({task.rawStatus})</span>
              ) : null}
            </DetailField>
            <DetailField label={t('sessions.backgroundTasks.field.kind', 'Type')}>
              {kindLabel(task.kind)}
              {task.actor ? <span className="text-muted-foreground"> · {task.actor}</span> : null}
            </DetailField>
            <DetailField
              label={
                task.startIsTurnTime
                  ? t('sessions.backgroundTasks.field.turnStarted', 'Turn started')
                  : t('sessions.backgroundTasks.field.started', 'Started')
              }
            >
              <span className="tabular-nums">{formatClock(task.startedAtMs, nowMs)}</span>
            </DetailField>
            <DetailField label={t('sessions.backgroundTasks.field.ended', 'Ended')}>
              <span className="tabular-nums">
                {formatClock(task.endIsTurnTime ? undefined : task.endedAtMs, nowMs)}
              </span>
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
          <section className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">
                {showSteps
                  ? t('sessions.backgroundTasks.output.recentSteps', 'Recent 10 steps')
                  : t('sessions.backgroundTasks.output.title', 'Terminal output')}
              </h3>
              {output ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    const element = terminal.current;
                    if (element) element.scrollTop = element.scrollHeight;
                    followOutput.current = true;
                  }}
                >
                  {t('sessions.backgroundTasks.output.bottom', 'Scroll to bottom')}
                </Button>
              ) : null}
            </div>
            {steps.length > 0 ? (
              <ol data-task-output className="space-y-2">
                {steps.map((step) => (
                  <li
                    key={step.id}
                    className="min-w-0 break-words rounded-md bg-muted/50 p-2 text-xs"
                  >
                    <div className="font-medium">{step.name}</div>
                    {step.input ? (
                      <div>
                        {t('sessions.backgroundTasks.output.input', 'Input')}{' '}
                        <span className="font-mono text-muted-foreground">{step.input}</span>
                      </div>
                    ) : null}
                    {step.result ? (
                      <div>
                        {t('sessions.backgroundTasks.output.result', 'Result')}{' '}
                        <span className="font-mono text-muted-foreground">{step.result}</span>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : output ? (
              <pre
                ref={terminal}
                data-task-output
                tabIndex={0}
                className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 p-2 font-mono text-xs"
                onScroll={(event) => {
                  const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                  followOutput.current = scrollHeight - scrollTop - clientHeight < 8;
                }}
              >
                {output}
              </pre>
            ) : nativePending ? (
              <p className="text-sm text-muted-foreground">
                {t('sessions.backgroundTasks.output.reading', 'Reading task output…')}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t('sessions.backgroundTasks.output.empty', 'This task has no readable output')}
                {' · '}
                {file?.error === 'binary'
                  ? t('sessions.backgroundTasks.output.binary', 'The output file is not text.')
                  : file?.code === 'file_not_found'
                    ? t(
                        'sessions.backgroundTasks.output.fileGone',
                        'The output file is no longer available.'
                      )
                    : file?.error && file.error !== 'unavailable'
                      ? file.error
                      : usesNativeOutput &&
                          nativeOutput?.error &&
                          nativeOutput.error !== 'unavailable'
                        ? nativeOutput.error
                        : task.outputFile
                          ? t(
                              'sessions.backgroundTasks.output.fileUnavailable',
                              'The output file is empty or could not be read.'
                            )
                          : t(
                              'sessions.backgroundTasks.output.unavailable',
                              'This session has not published a readable output source for the task.'
                            )}
              </p>
            )}
            {task.outputFile ? (
              <p className="break-all font-mono text-xs text-muted-foreground">{task.outputFile}</p>
            ) : null}
          </section>
          {running ? (
            <div className="flex flex-wrap items-center gap-2">
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!canStop || !!pending}
                  >
                    {t('sessions.backgroundTasks.stop', 'Stop')}
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogTitle>
                    {t('sessions.backgroundTasks.stopTitle', 'Stop this task?')}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {t(
                      'sessions.backgroundTasks.stopDescription',
                      'This will stop the selected background task.'
                    )}
                  </AlertDialogDescription>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{t('common.cancel', 'Cancel')}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void runControl('stop')}>
                      {t('sessions.backgroundTasks.stopConfirm', 'Confirm stop')}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              {!canStop ? (
                <p className="text-xs text-muted-foreground">
                  {checking
                    ? t('sessions.backgroundTasks.controlChecking', 'Checking session controls…')
                    : t(
                        'sessions.backgroundTasks.stopUnavailable',
                        'This session does not expose a task stop command.'
                      )}
                </p>
              ) : null}
            </div>
          ) : null}
          {task.kind === 'subagent' ? (
            <form
              className="min-w-0 space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                void runControl('send');
              }}
            >
              <label className="block text-sm font-medium">
                {t('sessions.backgroundTasks.message.label', 'Message to subagent')}
                <textarea
                  disabled={!canSend || !!pending}
                  rows={2}
                  value={message}
                  onChange={(event) => setMessage(event.currentTarget.value)}
                  className="mt-1 block w-full rounded-md border border-border bg-input-field p-2 text-sm disabled:bg-muted"
                />
              </label>
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={!canSend || !message.trim() || !!pending}
              >
                {t('sessions.backgroundTasks.message.send', 'Send')}
              </Button>
              {!canSend ? (
                <p className="text-xs text-muted-foreground">
                  {!running
                    ? t(
                        'sessions.backgroundTasks.message.finished',
                        'This task is no longer running.'
                      )
                    : checking
                      ? t('sessions.backgroundTasks.controlChecking', 'Checking session controls…')
                      : t(
                          'sessions.backgroundTasks.message.unavailable',
                          'This session does not expose direct subagent messaging.'
                        )}
                </p>
              ) : null}
            </form>
          ) : null}
          {feedback ? (
            <p
              role={feedback.type === 'error' ? 'alert' : 'status'}
              className="text-xs text-muted-foreground"
            >
              {feedback.text}
            </p>
          ) : null}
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
          {task.stopReason === 'time_limit' || task.stopReason === 'session_restart' ? (
            <DetailField label={t('sessions.backgroundTasks.field.stopReason', 'Why it stopped')}>
              {task.stopReason === 'time_limit'
                ? t(
                    'sessions.backgroundTasks.reason.timeLimit',
                    'Reached its background time limit.'
                  )
                : t(
                    'sessions.backgroundTasks.reason.sessionRestart',
                    'The previous session ended while the task was running.'
                  )}
            </DetailField>
          ) : null}
          {task.error && task.status === 'failed' ? (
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
