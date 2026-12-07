import { runningProjectTasks, type BrainLive } from './brain-live';
import type { BrainTask } from './brain-tasks';
import type { ReactNode } from 'react';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { WfHoldInfo } from '@lody/shared';
import { cn } from '@/lib/utils';
import { hm, type CardItem } from './jiangong-view';
import { findWfOwnerSession, TalkToOwnerButton } from './talk-to-owner';

const STALLED_SECONDS = 30 * 60;
const blockedStatuses = new Set([
  'blocked',
  'error',
  'timeout',
  'lost',
  'channel_error',
  'bad_accept',
]);

type SummaryProject = {
  project: string;
  flat: CardItem[];
  hasCards?: boolean;
  latest: number;
  hold?: WfHoldInfo;
};

function isReturned(card: CardItem) {
  const { status, kind, label, unverified } = card.main.wf;
  return (
    !unverified &&
    (status === 'review_fail' || label === '验收没过' || (status === 'fail' && kind === '验收'))
  );
}

function isDelivered(card: CardItem) {
  const { status, kind, label, unverified, cbFail } = card.main.wf;
  return (
    !unverified &&
    !cbFail &&
    !isReturned(card) &&
    (status === 'done' ||
      status === 'delivered' ||
      label === '已交付' ||
      (status === 'pass' && (kind === '验收' || label === '验收通过')))
  );
}

function httpLink(value: string | undefined) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function JiangongBoardSummary({
  groups,
  attention,
  counts,
  freshLedger,
  now,
  onProject,
  onAttention,
  onSession,
  brainOwners,
}: {
  groups: SummaryProject[];
  attention: ReadonlySet<string>;
  /**
   * 主脑泳道的计数存在时，「要你处理」「在跑」都以它为准（和首页、侧栏同一个数）；
   * null 时按旧逻辑数旧流程卡。
   */
  counts: { attention: number; running: number } | null;
  freshLedger?: ReactNode;
  now: Date;
  onProject: (project: string) => void;
  onAttention: () => void;
  onSession: (sessionId: string) => void;
  brainOwners?: {
    tasks: readonly BrainTask[];
    live: BrainLive;
    open: (task: BrainTask) => void;
    opensSession?: (task: BrainTask) => boolean;
  };
}) {
  const { t } = useTranslation();
  const nowSec = now.getTime() / 1000;
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const isToday = (card: CardItem) => card.updatedAt >= startOfDay && card.updatedAt <= nowSec;
  const stateLabels = {
    attention: t('jiangong.summary.attention', '要你处理'),
    blocked: t('jiangong.summary.blocked', '卡住'),
    running: t('jiangong.summary.running', '在跑'),
    delivered: t('jiangong.summary.delivered', '已交付'),
    idle: t('jiangong.summary.idle', '暂无动态'),
  };
  const rows = groups.map((group) => {
    const sorted = [...group.flat].sort((a, b) => b.updatedAt - a.updatedAt);
    const needsAction = sorted.filter((card) => attention.has(card.card));
    const running = group.hold ? [] : sorted.filter((card) => card.running);
    const delivered = sorted.filter(isDelivered);
    const eventCount = (matches: CardItem[]) =>
      new Set(matches.filter(isToday).map((card) => card.main.wf.verdictCard || card.card)).size;
    const blockers = sorted.flatMap((card) => {
      const wf = card.main.wf;
      if (wf.autoFix === 'done' || attention.has(card.card)) return [];
      const since =
        wf.status === 'running'
          ? (wf.lastOutputAt ?? wf.startedAt ?? card.updatedAt)
          : card.updatedAt;
      const overdue = since > 0 && nowSec - since > STALLED_SECONDS;
      const stalledRun = wf.status === 'running' && overdue;
      return wf.cbFail ||
        wf.status === 'needs_input' ||
        blockedStatuses.has(wf.status ?? '') ||
        (wf.unverified && Boolean(wf.blocker)) ||
        stalledRun
        ? [{ card, overdue, stalledRun }]
        : [];
    });
    const blocker = blockers.find((entry) => entry.overdue) ?? blockers[0];
    const primary = needsAction[0] ?? blocker?.card ?? running[0] ?? delivered[0] ?? sorted[0];
    const wf = primary?.main.wf;
    const status: keyof typeof stateLabels = needsAction.length
      ? 'attention'
      : group.hold || blocker
        ? 'blocked'
        : running.length
          ? 'running'
          : delivered.length
            ? 'delivered'
            : 'idle';
    const title = wf?.title || wf?.goal || primary?.card;
    const waitingForReply = wf?.status === 'needs_input' || wf?.status === 'waiting';
    const receiptSession = delivered
      .flatMap((card) => card.sessionIds)
      .find((id) => !id.startsWith('wf-card-'));
    const reason = wf?.cbFail
      ? t('jiangong.summary.resultDeliveryFailed', '结果没送到 cc：{{reason}}', {
          reason: wf.callback || t('jiangong.summary.resultChannelUnavailable', '通道异常'),
        })
      : wf?.blocker || wf?.detail;
    const sentence =
      status === 'attention'
        ? waitingForReply
          ? reason || t('jiangong.summary.reply', '回复「{{title}}」的待确认事项', { title })
          : t('jiangong.summary.checkFailure', '查看「{{title}}」并决定如何处理{{reason}}', {
              title,
              reason: reason ? ` · ${reason}` : '',
            })
        : group.hold
          ? group.hold.why || t('jiangong.summary.paused', '项目已暂停')
          : status === 'blocked'
            ? reason ||
              (blocker?.stalledRun
                ? t('jiangong.summary.noOutput', '「{{title}}」超过 30 分钟无新输出', { title })
                : t('jiangong.summary.blockerUnknown', '「{{title}}」暂停，原因取不到', { title }))
            : status === 'running'
              ? wf?.doing || title
              : title;
    const receipt = delivered.find((card) => httpLink(card.main.wf.previewHtml)) ?? delivered[0];
    const receiptCardId = receipt?.main.wf.of ?? receipt?.card;
    const receiptCards = receipt
      ? group.flat.filter(
          (card) => card.card === receiptCardId || card.main.wf.of === receiptCardId
        )
      : [];
    const archivedIds = new Set(
      group.flat.flatMap(({ main, others }) =>
        [main, ...others]
          .filter(({ session }) => session.isArchived)
          .map(({ session }) => session.id)
      )
    );
    const brainOwner = brainOwners
      ? runningProjectTasks(brainOwners.tasks, brainOwners.live, group.project)[0]
      : undefined;
    const hasCards = group.hasCards ?? group.flat.length > 0;
    return {
      onOpenBrainOwner: brainOwner && brainOwners ? () => brainOwners.open(brainOwner) : undefined,
      brainOwnerOpensSession: brainOwner && brainOwners?.opensSession?.(brainOwner),
      ownerReason: t(hasCards ? 'jiangong.ownerArchived' : 'jiangong.ownerNoWork'),
      ownerSession: findWfOwnerSession(group.flat, archivedIds),
      receiptOwnerSession: findWfOwnerSession(receiptCards),
      project: group.project,
      latest: Math.max(group.latest, group.hold?.at ?? 0),
      status,
      sentence: sentence?.trim().split(/\r?\n/, 1)[0] || t('jiangong.summary.empty', '暂无任务'),
      overdue:
        Boolean(blocker?.overdue) ||
        Boolean(group.hold?.at && nowSec - group.hold.at > STALLED_SECONDS),
      running: running.length,
      deliveries: eventCount(delivered),
      returns: eventCount(sorted.filter(isReturned)),
      link: httpLink(receipt?.main.wf.previewHtml),
      receiptSession,
    };
  });
  rows.sort(
    (a, b) =>
      Number(b.status === 'attention') - Number(a.status === 'attention') ||
      Number(b.overdue) - Number(a.overdue)
  );

  const stats = [
    {
      label: stateLabels.attention,
      count: counts ? counts.attention : attention.size,
      color: 'text-status-fail',
      onClick: onAttention,
    },
    {
      label: stateLabels.running,
      count: counts ? counts.running : rows.reduce((sum, row) => sum + row.running, 0),
      color: 'text-status-running',
    },
    {
      label: t('jiangong.summary.todayDelivered', '今天交付'),
      count: rows.reduce((sum, row) => sum + row.deliveries, 0),
      color: 'text-status-pass',
    },
    {
      label: t('jiangong.summary.todayReturned', '今天打回'),
      count: rows.reduce((sum, row) => sum + row.returns, 0),
      color: 'text-status-fail',
    },
  ];

  return (
    <section className="mx-auto w-full max-w-5xl space-y-3 px-3 py-3 sm:px-6 sm:py-5">
      <div
        className="grid grid-cols-4 divide-x divide-border/60 rounded-xl border border-border/70 bg-card"
        data-jg-overview
      >
        {stats.map(({ label, count, color, onClick }) => {
          const Tag = onClick ? 'button' : 'div';
          return (
            <Tag
              key={label}
              type={onClick ? 'button' : undefined}
              onClick={onClick}
              disabled={onClick ? count === 0 : undefined}
              className={cn(
                'flex min-w-0 flex-col items-center justify-center gap-0.5 px-1 py-2.5 sm:flex-row sm:gap-2',
                onClick && 'rounded-l-xl enabled:hover:bg-hover'
              )}
            >
              <span className="whitespace-nowrap text-xs text-muted-foreground">{label}</span>
              <strong className={cn('text-lg leading-6 tabular-nums', count > 0 && color)}>
                {count}
              </strong>
            </Tag>
          );
        })}
      </div>
      {freshLedger}
      <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card">
        {rows.map((row) => (
          <li
            key={row.project}
            className={cn('relative flex min-w-0 items-center', row.overdue && 'bg-amber-500/10')}
          >
            <button
              type="button"
              data-jg-project={row.project}
              aria-expanded={false}
              onClick={() => onProject(row.project)}
              className="grid min-h-14 min-w-0 flex-1 grid-cols-[minmax(0,auto)_auto_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-2 text-left hover:bg-hover sm:grid-cols-[7rem_minmax(0,1fr)_5rem_6rem_auto] sm:gap-x-3"
            >
              <span className="col-start-1 row-start-1 truncate text-sm font-semibold">
                {row.project}
              </span>
              <span
                className="col-span-3 col-start-1 row-start-2 truncate text-sm text-foreground/85 sm:col-span-1 sm:col-start-2 sm:row-start-1"
                title={row.sentence}
              >
                {row.sentence}
              </span>
              <span
                className={cn(
                  'col-start-2 row-start-1 w-max whitespace-nowrap rounded-md bg-muted px-1.5 text-xs font-medium sm:col-start-3',
                  row.status === 'attention' && 'bg-status-fail/10 text-status-fail',
                  row.status === 'running' && 'text-status-running',
                  row.status === 'delivered' && 'text-status-pass',
                  row.overdue && 'bg-amber-500/20 text-amber-800 dark:text-amber-300'
                )}
              >
                {stateLabels[row.status]}
              </span>
              <span
                className="col-start-3 row-start-1 justify-self-end whitespace-nowrap text-xs tabular-nums text-muted-foreground sm:col-start-4"
                title={t('jiangong.summary.updated', '最近更新')}
              >
                {Number.isFinite(row.latest) && row.latest > 0 ? (
                  <time dateTime={new Date(row.latest * 1000).toISOString()}>
                    {hm(row.latest, now)}
                  </time>
                ) : (
                  '—'
                )}
              </span>
              <ChevronRight
                aria-hidden
                className="col-start-4 row-span-2 row-start-1 size-4 text-muted-foreground sm:col-start-5 sm:row-span-1"
              />
            </button>
            <TalkToOwnerButton
              sessionId={row.ownerSession}
              onOpen={onSession}
              onOpenTask={row.onOpenBrainOwner}
              taskOpensSession={row.brainOwnerOpensSession}
              unavailableReason={row.ownerReason}
            />
            {row.link ? (
              <div className="flex shrink-0 flex-col items-stretch border-l border-border/60 sm:flex-row">
                <a
                  href={row.link}
                  target="_blank"
                  rel="noreferrer"
                  className="flex min-h-8 shrink-0 items-center justify-center gap-1 px-2 text-xs text-primary hover:underline sm:min-h-11"
                >
                  {t('jiangong.summary.artifact', '交付物')}
                  <ExternalLink aria-hidden className="hidden size-3 sm:block" />
                </a>
                <TalkToOwnerButton sessionId={row.receiptOwnerSession} onOpen={onSession} />
              </div>
            ) : row.receiptSession ? (
              <button
                type="button"
                onClick={() => {
                  if (row.receiptSession) onSession(row.receiptSession);
                }}
                className="min-h-11 shrink-0 px-2 text-xs text-primary hover:underline"
              >
                {t('jiangong.summary.receipt', '交付记录')}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
