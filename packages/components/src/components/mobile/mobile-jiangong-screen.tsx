import { useState, type ReactNode } from 'react';
import { PanelLeft } from 'lucide-react';
import { TalkToOwnerButton } from '../jiangong/talk-to-owner';
import { latestWfCards } from './latest-wf-cards';

export type MobileJiangongTone = 'run' | 'wait' | 'warn' | 'bad' | 'ok' | 'off';

export type MobileJiangongCard = {
  id: string;
  project: string;
  title: string;
  status: string;
  sessionId: string | null;
  /** 卡号，例如 lody-1203-ux03。 */
  cardId?: string;
  of?: string;
  /** 最近更新时间，Unix 秒。和 wf 卡上的 updatedAt 同一单位。 */
  updatedAt?: number;
  tone?: MobileJiangongTone;
  /** 项目行默认收起。只说明行是收着的，不参与计数和筛选。 */
  folded?: boolean;
  /** 没过，且已有后续卡接着做。只有这种失败卡才按七天收进「更早的」。 */
  superseded?: boolean;
};

type FilterId = 'wait' | 'run' | 'bad' | 'all';
type FilterMode = 'focus' | FilterId;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const TONE_BADGE: Record<MobileJiangongTone, string> = {
  run: 'bg-status-running-bg text-status-running',
  wait: 'bg-primary text-primary-foreground',
  warn: 'bg-status-running-bg text-status-warning',
  bad: 'bg-status-fail-bg text-status-fail',
  ok: 'bg-status-pass-bg text-status-pass',
  off: 'bg-muted text-muted-foreground',
};

const STATUS_TONE: Record<string, MobileJiangongTone> = {
  在跑: 'run',
  等你: 'wait',
  没验全: 'warn',
  没过: 'bad',
  通过: 'ok',
  已停: 'off',
  排队: 'off',
};

function toneOf(card: MobileJiangongCard): MobileJiangongTone {
  return card.tone ?? STATUS_TONE[card.status] ?? 'off';
}

function formatMobileJiangongAge(updatedAtSec: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - updatedAtSec * 1000);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

function ageLabel(card: MobileJiangongCard, nowMs: number): string | null {
  if (!card.updatedAt || card.updatedAt <= 0) return null;
  return formatMobileJiangongAge(card.updatedAt, nowMs);
}

function isOlderThanWeek(card: MobileJiangongCard, nowMs: number): boolean {
  if (!card.updatedAt || card.updatedAt <= 0) return false;
  return nowMs - card.updatedAt * 1000 > WEEK_MS;
}

function countCards(cards: readonly MobileJiangongCard[]) {
  let wait = 0;
  let run = 0;
  let bad = 0;
  for (const card of cards) {
    const tone = toneOf(card);
    if (tone === 'wait') wait += 1;
    else if (tone === 'run') run += 1;
    else if (tone === 'bad') bad += 1;
  }
  return { wait, run, bad, all: cards.length };
}

function hasActive(cards: readonly MobileJiangongCard[]): boolean {
  return cards.some((card) => {
    const tone = toneOf(card);
    return tone === 'wait' || tone === 'run';
  });
}

function applyMode(cards: readonly MobileJiangongCard[], mode: FilterMode): MobileJiangongCard[] {
  if (mode === 'wait') return cards.filter((card) => toneOf(card) === 'wait');
  if (mode === 'run') return cards.filter((card) => toneOf(card) === 'run');
  if (mode === 'bad') return cards.filter((card) => toneOf(card) === 'bad');
  if (mode === 'all') return [...cards];
  return [
    ...cards.filter((card) => toneOf(card) === 'wait'),
    ...cards.filter((card) => toneOf(card) === 'run'),
  ];
}

function foldsByAge(card: MobileJiangongCard): boolean {
  const tone = toneOf(card);
  if (tone === 'wait' || tone === 'run' || tone === 'warn') return false;
  if (tone === 'ok') return true;
  if (tone === 'bad') return card.superseded === true;
  return !card.status.includes('排队');
}

function splitByAge(cards: readonly MobileJiangongCard[], nowMs: number, showOlder: boolean) {
  const recent: MobileJiangongCard[] = [];
  const older: MobileJiangongCard[] = [];
  for (const card of cards) {
    if (foldsByAge(card) && isOlderThanWeek(card, nowMs)) older.push(card);
    else recent.push(card);
  }
  return {
    shown: showOlder ? [...recent, ...older] : recent,
    olderCount: older.length,
  };
}

function chipPressed(mode: FilterMode, id: FilterId): boolean {
  if (id === 'all') return mode === 'all';
  if (id === 'bad') return mode === 'bad';
  if (id === 'wait') return mode === 'focus' || mode === 'wait';
  return mode === 'focus' || mode === 'run';
}

export function MobileJiangongScreen({
  cards: allCards,
  projectTabs,
  attentionLabel,
  beforeCards,
  afterCards,
  archiveControls,
  archiveAction,
  restoreCount,
  children,
  nowMs,
  onBack,
  onOpen,
  onOpenDrawer,
}: {
  cards: readonly MobileJiangongCard[];
  projectTabs?: ReactNode;
  attentionLabel?: string | null;
  beforeCards?: ReactNode;
  afterCards?: ReactNode;
  archiveControls?: ReactNode;
  restoreCount?: number;
  archiveAction?: (card: MobileJiangongCard) => ReactNode;
  children?: ReactNode;
  /** 注入时钟，默认当前时间。测试用它固定「几分钟前」。 */
  nowMs?: number;
  onBack: () => void;
  onOpen: (sessionId: string) => void;
  /** 打开侧栏抽屉。不传就不显示触发按钮。 */
  onOpenDrawer?: () => void;
}) {
  const clock = nowMs ?? Date.now();
  const [picked, setPicked] = useState<FilterMode | null>(null);
  const [showOlder, setShowOlder] = useState(false);
  const [lastRestored, setLastRestored] = useState(restoreCount);
  if (restoreCount !== lastRestored) {
    setLastRestored(restoreCount);
    setPicked('all');
  }
  const cards = latestWfCards(allCards, (card) => card.updatedAt ?? 0);
  const mode = picked ?? (hasActive(cards) ? 'focus' : 'all');
  const counts = countCards(cards);

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col overflow-x-hidden bg-background text-foreground">
      <header className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border/50 px-2">
        {onOpenDrawer ? (
          <button
            type="button"
            aria-label="打开侧栏"
            onClick={onOpenDrawer}
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl"
          >
            <PanelLeft className="h-5 w-5" aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label="返回"
          onClick={onBack}
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl px-3 text-base"
        >
          返回
        </button>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold">监工</h1>
        {attentionLabel ? <span className="text-sm text-status-fail">{attentionLabel}</span> : null}
      </header>
      {archiveControls}
      {projectTabs ? (
        <div className="shrink-0 border-b border-border/50 px-2 py-1">{projectTabs}</div>
      ) : null}
      {cards.length ? (
        <FilterBar counts={counts} mode={mode} onPick={setPicked} />
      ) : null}
      <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        {beforeCards}
        {cards.length ? (
          <MobileJiangongCardList
            cards={cards}
            archiveAction={archiveAction}
            mode={mode}
            nowMs={clock}
            showOlder={showOlder}
            onToggleOlder={() => setShowOlder((open) => !open)}
            onOpen={onOpen}
          />
        ) : null}
        {children}
        {afterCards}
        {!cards.length && !children ? (
          <p className="px-1 py-8 text-center text-base text-muted-foreground">
            暂无在跑或需处理的任务
          </p>
        ) : null}
      </div>
    </section>
  );
}

function FilterBar({
  counts,
  mode,
  onPick,
}: {
  counts: { wait: number; run: number; bad: number; all: number };
  mode: FilterMode;
  onPick: (mode: FilterMode) => void;
}) {
  const chips: Array<{ id: FilterId; label: string }> = [
    { id: 'wait', label: `等你 ${counts.wait}` },
    { id: 'run', label: `在跑 ${counts.run}` },
    { id: 'bad', label: `没过 ${counts.bad}` },
    { id: 'all', label: `全部 ${counts.all}` },
  ];
  return (
    <div
      data-jiangong-filters
      className="flex min-w-0 shrink-0 gap-2 px-3 py-1"
      style={{ overflowX: 'auto' }}
    >
      {chips.map((chip) => {
        const pressed = chipPressed(mode, chip.id);
        return (
          <button
            key={chip.id}
            type="button"
            data-filter={chip.id}
            aria-pressed={pressed}
            onClick={() => onPick(chip.id)}
            className={
              'inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full px-3 text-sm font-medium ' +
              (pressed ? 'bg-foreground text-background' : 'bg-muted text-foreground')
            }
          >
            {chip.label}
          </button>
        );
      })}
    </div>
  );
}

export function MobileJiangongCardList({
  cards,
  onOpen,
  mode = 'all',
  nowMs,
  showOlder = true,
  onToggleOlder,
  archiveAction,
}: {
  cards: readonly MobileJiangongCard[];
  onOpen: (sessionId: string) => void;
  mode?: FilterMode;
  nowMs?: number;
  showOlder?: boolean;
  onToggleOlder?: () => void;
  archiveAction?: (card: MobileJiangongCard) => ReactNode;
}) {
  const clock = nowMs ?? Date.now();
  const filtered = applyMode(cards, mode);
  const aged =
    mode === 'all' ? splitByAge(filtered, clock, showOlder) : { shown: filtered, olderCount: 0 };

  return (
    <div className="min-w-0">
      {aged.shown.length ? (
        <ul className="flex min-w-0 flex-col gap-3">
          {aged.shown.map((card) => (
            <li key={card.id} className="min-w-0">
              <JiangongCardFace card={card} nowMs={clock} onOpen={onOpen} />
              {archiveAction?.(card)}
            </li>
          ))}
        </ul>
      ) : aged.olderCount === 0 ? (
        <p className="px-1 py-8 text-center text-base text-muted-foreground">没有这类卡</p>
      ) : null}
      {aged.olderCount > 0 ? (
        <button
          type="button"
          onClick={onToggleOlder}
          className="mt-3 flex min-h-11 w-full min-w-0 items-center justify-center rounded-2xl border border-border/60 px-3 text-sm text-muted-foreground"
        >
          {`更早的 ${aged.olderCount} 张`}
        </button>
      ) : null}
    </div>
  );
}

function JiangongCardFace({
  card,
  nowMs,
  onOpen,
}: {
  card: MobileJiangongCard;
  nowMs: number;
  onOpen: (sessionId: string) => void;
}) {
  const when = ageLabel(card, nowMs);
  const queued = card.status.includes('排队');
  return (
    <article className="mobile-glass-card flex w-full min-w-0 items-center rounded-2xl border">
      <button
        type="button"
        data-session-id={card.sessionId ?? undefined}
        disabled={card.sessionId == null}
        onClick={() => {
          if (card.sessionId) onOpen(card.sessionId);
        }}
        className="flex min-h-11 w-full min-w-0 flex-col items-start justify-center gap-1 break-words px-4 py-3 text-left"
      >
        <span className="flex w-full min-w-0 items-baseline gap-2">
          <span className="min-w-0 truncate text-sm text-muted-foreground">{card.project}</span>
          {card.cardId ? (
            <span
              data-card-id={card.cardId}
              className="min-w-0 max-w-[70%] truncate font-mono text-xs text-muted-foreground"
            >
              {card.cardId}
            </span>
          ) : null}
          {when ? (
            <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground">{when}</span>
          ) : null}
        </span>
        <span data-card-title={card.title} className="w-full break-words text-base font-medium">
          {card.title}
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <span
            data-status={card.status}
            className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium ${TONE_BADGE[toneOf(card)]}`}
          >
            {card.status}
          </span>
          {queued ? <span className="text-sm text-muted-foreground">等空位</span> : null}
        </span>
      </button>
      <TalkToOwnerButton sessionId={card.sessionId} onOpen={onOpen} />
    </article>
  );
}
