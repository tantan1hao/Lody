import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { getMachineRoomId, type MachineId } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/ui/dialog';
import { cn } from '@/lib/utils';
import {
  BRAIN_COMMAND_PREFIX,
  BRAIN_RECEIPT_PREFIX,
  BRAIN_RECEIPT_TIMEOUT,
  brainActivity,
  brainReceipt,
  parseBrainLive,
  recentBrainCommands,
  runningProjectTasks,
  type BrainCommand,
  type BrainLiveEntry,
  type BrainReceipt,
} from './brain-live';
import {
  fmtBrainTime,
  resolveBrainOwnerSession,
  type BrainTask,
  type BrainTasksBoard,
} from './brain-tasks';

const DETAIL_HISTORY_KEY = 'lodyBrainTaskDetail';
const DETAIL_RETURN_KEY = 'lodyBrainTaskReturn';

type OwnerSessionAccess = {
  hasSession: (sessionId: string) => boolean;
  open: (sessionId: string, taskId: string) => void;
  currentSessionId?: string;
};

type RequestedDetail = { taskId: string; close: () => void };

export function useBrainTaskDetails(
  board: BrainTasksBoard | null,
  machine: unknown,
  now: Date,
  sessionAccess?: OwnerSessionAccess,
  requested?: RequestedDetail
) {
  const meta = machine as Record<string, unknown> | undefined;
  const live = useMemo(() => parseBrainLive(meta?.brainLive), [meta?.brainLive]);
  const returned = useRef(sessionAccess ? window.history.state?.[DETAIL_RETURN_KEY] : undefined);
  const [selectedId, setSelectedId] = useState<string | undefined>(() => returned.current?.taskId);
  const returnFocus = useRef<HTMLElement | null>(null);
  const historyEntry = useRef<string | null>(returned.current?.entry ?? null);
  const selected = board?.tasks.find((task) => task.id === (selectedId ?? requested?.taskId));

  useEffect(() => {
    const onBack = () => {
      if (
        historyEntry.current &&
        window.history.state?.[DETAIL_HISTORY_KEY] !== historyEntry.current
      ) {
        historyEntry.current = null;
        setSelectedId(undefined);
      }
    };
    window.addEventListener('popstate', onBack);
    return () => window.removeEventListener('popstate', onBack);
  }, []);

  const close = useCallback(() => {
    if (
      historyEntry.current &&
      window.history.state?.[DETAIL_HISTORY_KEY] === historyEntry.current
    ) {
      window.history.back();
    } else if (requested) {
      requested.close();
    }
    historyEntry.current = null;
    setSelectedId(undefined);
  }, [requested]);

  useEffect(() => {
    if (board && selectedId && !selected) close();
  }, [board, close, selectedId, selected]);

  const open = (task: BrainTask) => {
    if (!historyEntry.current && !requested) {
      returnFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const entry = `${Date.now()}-${Math.random()}`;
      window.history.pushState({ ...window.history.state, [DETAIL_HISTORY_KEY]: entry }, '');
      historyEntry.current = entry;
    }
    setSelectedId(task.id);
  };

  const peers =
    selected?.project && board
      ? runningProjectTasks(board.tasks, live, selected.project).filter(
          (task) => task.id !== selected.id
        )
      : [];

  const resolveSession = (task: BrainTask) =>
    resolveBrainOwnerSession(task, sessionAccess?.hasSession);
  const visit = (task: BrainTask) => {
    const sessionId = resolveSession(task);
    if (sessionId && sessionAccess) sessionAccess.open(sessionId, task.id);
    else open(task);
  };
  const selectedSession = selected && resolveSession(selected);

  return {
    live,
    open,
    visit,
    hasOwnerSession: (task: BrainTask) => Boolean(resolveSession(task)),
    dialog: selected && (
      <Dialog
        open
        onOpenChange={(isOpen) => {
          if (!isOpen) close();
        }}
      >
        <DialogContent
          noAnimation
          aria-describedby={undefined}
          className="block w-[calc(100%-1.5rem)] max-h-[calc(100dvh-1.5rem-var(--safe-area-top)-var(--safe-area-bottom))] overflow-y-auto overflow-x-hidden overscroll-contain [overflow-wrap:anywhere]"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (event.currentTarget instanceof HTMLElement)
              event.currentTarget.focus({ preventScroll: true });
            if (returned.current && event.currentTarget instanceof HTMLElement) {
              event.currentTarget.scrollTop = returned.current.scrollTop;
              returned.current = undefined;
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus.current?.focus({ preventScroll: true });
          }}
        >
          <BrainTaskDetail
            key={selected.id}
            task={selected}
            live={live.get(selected.id)}
            machineId={board?.machineId}
            meta={meta}
            now={now}
            peers={peers}
            noOwnerSession={Boolean(sessionAccess && !selectedSession)}
            onOpenSession={
              selectedSession && sessionAccess && selectedSession !== sessionAccess.currentSessionId
                ? () => {
                    const dialog = document.activeElement?.closest('[role="dialog"]');
                    window.history.replaceState(
                      {
                        ...window.history.state,
                        [DETAIL_RETURN_KEY]: {
                          taskId: selected.id,
                          entry: historyEntry.current,
                          scrollTop: dialog?.scrollTop ?? 0,
                        },
                      },
                      ''
                    );
                    sessionAccess.open(selectedSession, selected.id);
                  }
                : undefined
            }
            onSelect={(task) => {
              const dialog = document.activeElement?.closest('[role="dialog"]');
              dialog?.scrollTo(0, 0);
              if (dialog instanceof HTMLElement) dialog.focus({ preventScroll: true });
              setSelectedId(task.id);
            }}
          />
        </DialogContent>
      </Dialog>
    ),
  };
}

export function useBrainTaskStatus(status: string) {
  const { t } = useTranslation();
  switch (status) {
    case '等长官':
      return t('jiangong.ownerDetail.waiting');
    case '进行中':
      return t('jiangong.ownerDetail.running');
    case '已完成':
      return t('jiangong.ownerDetail.completed');
    default:
      return status;
  }
}

export function BrainTaskDetail({
  task,
  live,
  machineId,
  meta,
  now,
  peers = [],
  onSelect,
  noOwnerSession,
  onOpenSession,
}: {
  task: BrainTask;
  live?: BrainLiveEntry;
  machineId?: string;
  meta?: Record<string, unknown>;
  now: Date;
  peers?: BrainTask[];
  onSelect?: (task: BrainTask) => void;
  noOwnerSession?: boolean;
  onOpenSession?: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const lastRef = useRef<HTMLParagraphElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const element = lastRef.current;
    if (!element || expanded) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight);
    measure();
    if (!window.ResizeObserver) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [live?.last, expanded]);

  const running = task.status === '进行中';
  const status = useBrainTaskStatus(task.status);
  const activity = brainActivity(task, live);
  const minutes = Math.max(0, Math.floor((now.getTime() - activity) / 60_000));
  const idle = activity > 0 && minutes >= 30;
  const activityLabel = activity
    ? idle
      ? t('jiangong.ownerDetail.stale', { count: minutes })
      : minutes
        ? t('jiangong.ownerDetail.minutesAgo', { count: minutes })
        : t('jiangong.ownerDetail.justNow')
    : undefined;
  const round = task.round ?? live?.round;
  const fields = [
    { label: t('jiangong.ownerDetail.status'), value: status },
    { label: t('jiangong.ownerDetail.owner'), value: task.owner },
    {
      label: t('jiangong.ownerDetail.round'),
      value: round === undefined ? undefined : t('jiangong.ownerDetail.roundNumber', { round }),
    },
    {
      label: t('jiangong.ownerDetail.started'),
      value: fmtBrainTime(task.startedAt, now),
      date: task.startedAt,
    },
    {
      label: t('jiangong.ownerDetail.activity'),
      value: activityLabel,
      date: activity ? new Date(activity).toISOString() : undefined,
      warn: idle,
    },
    { label: t('jiangong.ownerDetail.note'), value: task.note },
    { label: t('jiangong.ownerDetail.product'), value: task.product },
    { label: t('jiangong.ownerDetail.deadline'), value: task.deadline },
  ];
  return (
    <div className="min-w-0 space-y-4" data-brain-task-detail={task.id}>
      <DialogTitle className="pr-8 leading-snug">{task.title}</DialogTitle>
      {onOpenSession ? (
        <Button variant="outline" onClick={onOpenSession}>
          {t('jiangong.ownerDetail.openSession')}
        </Button>
      ) : noOwnerSession ? (
        <p className="text-sm text-muted-foreground">{t('jiangong.ownerDetail.noSession')}</p>
      ) : null}
      <dl className="grid gap-2 text-sm">
        {fields
          .filter((field) => field.value)
          .map(({ label, value, date, warn }) => (
            <div key={label} className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-2">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className={cn('whitespace-pre-wrap', warn && 'font-semibold text-status-fail')}>
                {date ? <time dateTime={date}>{value}</time> : value}
              </dd>
            </div>
          ))}
      </dl>
      {running ? (
        <section className="space-y-1 rounded-lg border p-3 text-sm">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h3 className="font-semibold">{t('jiangong.ownerDetail.last')}</h3>
            {live?.last && live.lastAt ? (
              <time dateTime={live.lastAt} className="text-xs text-muted-foreground">
                {fmtBrainTime(live.lastAt, now)}
              </time>
            ) : null}
          </div>
          {live?.last ? (
            <>
              <p
                ref={lastRef}
                data-brain-last
                className={cn('whitespace-pre-wrap', !expanded && 'line-clamp-4')}
              >
                {live.last}
              </p>
              {overflows || expanded ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  className="min-h-9 text-primary"
                  onClick={() => setExpanded(!expanded)}
                >
                  {t(expanded ? 'jiangong.ownerDetail.collapse' : 'jiangong.ownerDetail.expand')}
                </button>
              ) : null}
            </>
          ) : (
            <p className="text-muted-foreground">{t('jiangong.ownerDetail.noLast')}</p>
          )}
        </section>
      ) : null}
      <BrainSteering task={task} machineId={machineId} meta={meta} />
      {peers.length ? (
        <section className="space-y-1 text-sm">
          <h3 className="font-semibold">{t('jiangong.ownerDetail.peers')}</h3>
          {peers.map((peer) => (
            <button
              key={peer.id}
              type="button"
              className="block min-h-9 w-full rounded-md px-2 text-left text-primary hover:bg-hover"
              onClick={() => onSelect?.(peer)}
            >
              {peer.title}
            </button>
          ))}
        </section>
      ) : null}
    </div>
  );
}

function BrainSteering({
  task,
  machineId,
  meta,
}: {
  task: BrainTask;
  machineId?: string;
  meta?: Record<string, unknown>;
}) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const canSteer = task.talk === 'steer' && task.status === '进行中';
  const [draft, setDraft] = useState('');
  const [writeError, setWriteError] = useState(false);
  const [sending, setSending] = useState(false);
  const [written, setWritten] = useState<{ id: string; text: string; at: number }>();
  const [clock, setClock] = useState(Date.now);
  const sendingRef = useRef(false);
  const restored = useRef(new Set<string>());
  const writtenEcho = written && meta?.[BRAIN_COMMAND_PREFIX + written.id];
  useEffect(() => {
    if (writtenEcho !== undefined) setWritten(undefined);
  }, [writtenEcho]);
  const history = recentBrainCommands(meta, task.id);
  // Keep immediate local feedback until the same command arrives through the metadata cache.
  if (written && writtenEcho === undefined) {
    history.unshift(written);
    history.length = Math.min(history.length, 3);
  }
  const messages = history.map((entry) => ({
    ...entry,
    receipt: brainReceipt(
      meta?.[BRAIN_RECEIPT_PREFIX + entry.id],
      entry.at,
      Math.max(clock, Date.now())
    ),
  }));
  const nextTimeout = Math.min(
    ...messages
      .filter(({ receipt }) => receipt.state === 'pending')
      .map(({ at }) => at + BRAIN_RECEIPT_TIMEOUT)
  );
  useEffect(() => {
    if (!Number.isFinite(nextTimeout)) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(0, nextTimeout - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [nextTimeout]);

  useEffect(() => {
    if (!canSteer || draft || sending) return;
    const recoverable = messages.filter(
      ({ receipt }) => receipt.state === 'failed' || receipt.state === 'timeout'
    );
    const failed = recoverable.find(({ id }) => !restored.current.has(id));
    if (!failed) return;
    restored.current = new Set(recoverable.map(({ id }) => id));
    setDraft(failed.text);
  }, [canSteer, draft, messages, sending]);

  async function send() {
    const text = Array.from(draft.trim()).slice(0, 500).join('');
    if (!canSteer || !text || sendingRef.current) return;
    if (!runtime || !machineId) {
      setWriteError(true);
      return;
    }
    sendingRef.current = true;
    setSending(true);
    setWriteError(false);
    const at = Date.now();
    const id = `${at.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const command: BrainCommand = { action: 'steer', task: task.id, text, at };
    try {
      await runtime.writer.upsertDocMeta(getMachineRoomId(machineId as MachineId), {
        [BRAIN_COMMAND_PREFIX + id]: JSON.stringify(command),
      });
      setWritten({ id, text, at });
      setDraft('');
    } catch {
      setWriteError(true);
    } finally {
      setSending(false);
      sendingRef.current = false;
    }
  }

  function receiptLabel(receipt: BrainReceipt) {
    if (receipt.state === 'failed' && receipt.reason) return receipt.reason;
    return t(`jiangong.ownerDetail.receipt.${receipt.state}`);
  }

  return (
    <section className="space-y-2 text-sm">
      {messages.length ? (
        <>
          <h3 className="font-semibold">{t('jiangong.ownerDetail.history')}</h3>
          <ol className="space-y-2" aria-live="polite">
            {messages.map(({ id, text, receipt }) => (
              <li
                key={id}
                className="rounded-lg border px-3 py-2"
                data-brain-receipt={receipt.state}
              >
                <p className="whitespace-pre-wrap">{text}</p>
                <p
                  className={cn(
                    'text-xs text-muted-foreground',
                    (receipt.state === 'failed' || receipt.state === 'timeout') &&
                      'text-status-fail'
                  )}
                >
                  {receiptLabel(receipt)}
                  {receipt.state === 'seen' && receipt.at ? (
                    <>
                      {' '}
                      ·{' '}
                      <time dateTime={new Date(receipt.at).toISOString()}>
                        {fmtBrainTime(new Date(receipt.at).toISOString(), new Date())}
                      </time>
                    </>
                  ) : null}
                </p>
              </li>
            ))}
          </ol>
        </>
      ) : null}
      {canSteer ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <label className="block font-semibold" htmlFor="brain-steer-text">
            {t('jiangong.ownerDetail.message')}
          </label>
          <textarea
            id="brain-steer-text"
            rows={2}
            value={draft}
            readOnly={sending}
            onChange={(event) => setDraft(Array.from(event.target.value).slice(0, 500).join(''))}
            className="w-full resize-y rounded-md border border-input-border bg-input-field px-3 py-2 text-base"
            aria-describedby="brain-steer-hint"
          />
          <div className="flex items-center gap-3">
            <p id="brain-steer-hint" className="min-w-0 flex-1 text-xs text-muted-foreground">
              {t('jiangong.ownerDetail.hint')}
            </p>
            <Button type="submit" disabled={sending || !draft.trim()}>
              {t('jiangong.ownerDetail.send')}
            </Button>
          </div>
          {writeError ? (
            <p role="alert" className="text-status-fail">
              {t('jiangong.ownerDetail.writeFailed')}
            </p>
          ) : null}
        </form>
      ) : (
        <p className="text-muted-foreground">{t('jiangong.ownerDetail.unavailable')}</p>
      )}
    </section>
  );
}
