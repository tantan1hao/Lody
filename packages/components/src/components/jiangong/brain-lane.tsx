import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { cn } from '@/lib/utils';
import { getMachineRoomId, type MachineId } from '@lody/shared';
import { useBrainTaskDetails } from './brain-task-detail';
import { TONE_STYLE, type Tone } from './jiangong-view';
import {
  brainLedgerStaleDays,
  brainTaskIsArchived,
  countBrainTasks,
  fmtBrainTime,
  pickBrainTasks,
  type BrainTask,
  type BrainTasksBoard,
} from './brain-tasks';

function toneOfBrain(status: string): Tone {
  if (status === '等长官') return 'wait';
  if (status === '进行中') return 'run';
  if (status === '已完成') return 'ok';
  return 'off';
}

function useMinuteNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function BrainTaskCard({
  task,
  now,
  compact,
  onOpen,
  firstRunning,
  opensSession,
}: {
  task: BrainTask;
  now: Date;
  compact?: boolean;
  onOpen?: (task: BrainTask) => void;
  firstRunning?: boolean;
  opensSession?: boolean;
}) {
  const digest = task.kind === 'digest';
  const tone = TONE_STYLE[digest ? 'off' : toneOfBrain(task.status)];
  const when = fmtBrainTime(task.updatedAt ?? task.startedAt, now);
  const Tag = onOpen ? 'button' : 'div';
  return (
    <Tag
      type={onOpen ? 'button' : undefined}
      onClick={onOpen ? () => onOpen(task) : undefined}
      aria-haspopup={onOpen && !opensSession ? 'dialog' : undefined}
      data-brain-task={task.id}
      data-brain-first-running={firstRunning || undefined}
      className={cn(
        'flex min-w-0 flex-col gap-1 rounded-lg border px-2.5 py-2',
        tone.card,
        compact ? 'w-full' : 'w-full shrink-0 sm:w-[260px]',
        onOpen && 'cursor-pointer text-left hover:border-primary/50',
        task.status === '已完成' && 'opacity-70'
      )}
      title={task.note ? `${task.title}\n${task.note}` : task.title}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          className={cn('shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium', tone.badge)}
        >
          {digest ? '每晚汇总' : task.status}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground">
          {task.title}
        </span>
        {task.deadline ? (
          <span
            data-brain-deadline={task.id}
            className="shrink-0 rounded bg-status-fail/10 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-status-fail"
          >
            期限 {task.deadline}
          </span>
        ) : null}
      </span>
      {task.note ? (
        <span className="line-clamp-2 text-[11px] leading-snug text-muted-foreground">
          {task.note}
        </span>
      ) : null}
      {task.product ? (
        <span
          data-brain-product={task.id}
          className="block truncate text-[11px] leading-snug text-muted-foreground"
        >
          成品在哪：{task.product}
        </span>
      ) : null}
      <span className="flex items-center gap-1.5 text-[10.5px] tabular-nums text-muted-foreground">
        {task.owner ? <span className="truncate">{task.owner}</span> : null}
        {when ? <span className="ml-auto shrink-0">更新 {when}</span> : null}
      </span>
    </Tag>
  );
}

/**
 * 监工看板顶部的「主脑」泳道：主脑（cc）自己的任务。数据来自机器信息的 brainTasks 键；
 * 没有任何机器写过这个键时整条不显示。variant=board 手机上竖排（等长官的排最前，
 * 不用横向滑）、桌面横向一排（可横滑），variant=panel 竖排（会话侧栏里的监工面板）。
 * kind=digest 的每晚汇总不算任何状态数，单独排在最后。
 */
export function BrainLane({ variant = 'board' }: { variant?: 'board' | 'panel' }) {
  const machines = useAtomValue(machineMetaCacheAtom);
  const data = useMemo(() => pickBrainTasks(Object.values(machines)), [machines]);
  const now = useMinuteNow();
  const details = useBrainTaskDetails(
    data,
    data?.machineId ? machines[getMachineRoomId(data.machineId as MachineId)] : undefined,
    now
  );
  if (!data) return null;
  return (
    <>
      <BrainLaneContent
        key={Boolean(brainLedgerStaleDays(data, now.getTime())).toString()}
        data={data}
        now={now}
        variant={variant}
        onOpen={details.open}
      />
      {details.dialog}
    </>
  );
}

export function BrainLaneContent({
  data,
  now,
  variant,
  onOpen,
  focusRunning = false,
  opensSession,
}: {
  data: BrainTasksBoard;
  now: Date;
  variant: 'board' | 'panel';
  onOpen?: (task: BrainTask) => void;
  focusRunning?: boolean;
  opensSession?: (task: BrainTask) => boolean;
}) {
  const { t } = useTranslation();
  const staleDays = brainLedgerStaleDays(data, now.getTime());
  const [open, setOpen] = useState(!staleDays || focusRunning);
  const [showDone, setShowDone] = useState(false);
  const tasks = data.tasks.filter((task) => !brainTaskIsArchived(task, now.getTime()));
  const digest = tasks.filter((task) => task.kind === 'digest');
  const rest = tasks.filter((task) => task.kind !== 'digest');
  const counts = countBrainTasks(tasks);
  const active = rest.filter((t) => t.status !== '已完成');
  const done = rest.filter((t) => t.status === '已完成');
  const shown = showDone ? [...active, ...done, ...digest] : [...active, ...digest];
  const firstRunningId = shown.find(
    (task) => task.status === '进行中' && task.kind !== 'digest'
  )?.id;
  const listRef = useRef<HTMLDivElement>(null);
  const jumped = useRef(false);
  useEffect(() => {
    if (!focusRunning) {
      jumped.current = false;
      return;
    }
    if (jumped.current || !firstRunningId) return;
    const card = listRef.current?.querySelector('[data-brain-first-running]');
    if (card) {
      card.scrollIntoView({ block: 'center', inline: 'nearest' });
      jumped.current = true;
    }
  }, [focusRunning, firstRunningId]);
  const panel = variant === 'panel';
  const syncedAt = fmtBrainTime(data.updatedAt, now);

  return (
    <div
      data-brain-lane
      className={cn(
        'shrink-0 border-b border-border/45 bg-muted/20',
        panel ? 'px-2.5 py-2' : 'px-4 py-2'
      )}
    >
      <div className="flex min-w-0 items-center gap-2 text-[12px]">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className={cn(
            'flex min-w-0 items-center gap-1',
            staleDays ? 'text-muted-foreground' : 'font-semibold text-foreground'
          )}
          aria-expanded={open}
        >
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          {staleDays ? (
            t('jiangong.brainLedgerStale', 'Brain ledger last updated {{count}} days ago', {
              count: staleDays,
            })
          ) : (
            <>
              <Brain className="h-3.5 w-3.5" />
              主脑
            </>
          )}
        </button>
        {!staleDays || open ? (
          <span className="flex min-w-0 items-center gap-2 truncate text-[11px] tabular-nums text-muted-foreground">
            {counts.等长官 ? (
              <span className="font-medium text-foreground">{counts.等长官} 等长官</span>
            ) : null}
            {counts.进行中 ? (
              <span className="text-status-running">{counts.进行中} 进行中</span>
            ) : null}
            {counts.已完成 ? <span>{counts.已完成} 已完成</span> : null}
            {syncedAt ? <span className="hidden sm:inline">· 台账 {syncedAt}</span> : null}
          </span>
        ) : null}
        {done.length > 0 && open ? (
          <button
            type="button"
            onClick={() => setShowDone((v) => !v)}
            className={cn(
              'ml-auto shrink-0 rounded-full px-2 py-0.5 text-[11px] transition-colors hover:bg-hover hover:text-foreground',
              showDone ? 'text-foreground' : 'text-muted-foreground'
            )}
          >
            {showDone ? '收起已完成' : `已完成 (${done.length})`}
          </button>
        ) : null}
      </div>
      {open ? (
        shown.length === 0 ? (
          <div className="pt-1.5 text-[11px] text-muted-foreground">
            {data.tasks.length === 0 ? '主脑暂无任务' : '主脑手上没有未完成的任务'}
          </div>
        ) : (
          <div
            ref={listRef}
            data-brain-lane-list
            className={cn(
              'pt-2',
              panel
                ? 'flex flex-col gap-1.5'
                : 'flex flex-col gap-1.5 pb-1 sm:flex-row sm:gap-2 sm:overflow-x-auto'
            )}
          >
            {shown.map((t) => (
              <BrainTaskCard
                key={t.id}
                task={t}
                now={now}
                compact={panel}
                onOpen={onOpen}
                opensSession={opensSession?.(t)}
                firstRunning={t.id === firstRunningId}
              />
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
