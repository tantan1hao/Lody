import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { BrainLaneCounts } from '../jiangong/brain-tasks';
import { sortBrainNeedsYou, timeOf } from '../jiangong/brain-tasks';
import { isShelvedFailure } from '../jiangong/wf-card-activity';
import type { RadarHomeCard, RadarSync } from './mobile-radar-cards';
import { RadarHomeList } from './mobile-radar-list';
import { latestWfCards } from './latest-wf-cards';

const TITLE_LIMIT = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
const PASSED_LABELS = new Set(['通过', '自测通过', '验收通过']);

export type HomeGlanceCard = {
  /** 卡号。 */
  id?: string;
  /** 监工里这张验收卡验的是哪张卡。同一根卡只靠这个字段合并。 */
  of?: string;
  tone: string;
  title: string;
  updatedAtMs?: number;
  lastOutputAtMs?: number;
  unverified?: boolean;
  running?: boolean;
  project?: string;
  status?: string;
  label?: string;
};

export type HomeGlanceRow = {
  id: 'decide' | 'run' | 'miss';
  count: number;
  title: string;
};

/** 首页「要你处理」逐行列出的一件事：标题、期限、说明、成品在哪。 */
export type HomeNeedsYouItem = {
  id: string;
  title: string;
  deadline?: string;
  note?: string;
  product?: string;
};

export type HomeGlanceModel =
  | { kind: 'clear' }
  | { kind: 'rows'; rows: HomeGlanceRow[]; needsYouItems: HomeNeedsYouItem[] };

type GlanceEntry = { title: string; updatedAtMs: number; rank: number };

function glanceLabel(t: TFunction, row: HomeGlanceRow): string {
  switch (row.id) {
    case 'decide':
      return t('mobile.home.glance.decide', 'Needs you {{count}}', { count: row.count });
    case 'run':
      return t('mobile.home.glance.run', 'Running {{count}}', { count: row.count });
    case 'miss':
      return t('mobile.home.glance.miss', 'Failed or unchecked {{count}}', { count: row.count });
  }
}

function clipTitle(title: string): string {
  const text = title.replace(/\s+/gu, ' ').trim();
  if (text.length <= TITLE_LIMIT) return text;
  return text.slice(0, TITLE_LIMIT);
}

function headline(entries: GlanceEntry[]): string {
  const ranked = [...entries].filter((entry) => entry.title.trim());
  ranked.sort(
    (a, b) => a.rank - b.rank || b.updatedAtMs - a.updatedAtMs || a.title.localeCompare(b.title)
  );
  return ranked[0] ? clipTitle(ranked[0].title) : '';
}

function isPassed(card: HomeGlanceCard): boolean {
  return card.tone === 'ok' || PASSED_LABELS.has(card.label ?? '');
}

function isStopped(card: HomeGlanceCard): boolean {
  return card.status === 'stopped' || card.label === '已停';
}

function isFresh(updatedAtMs: number, nowMs: number): boolean {
  return updatedAtMs > 0 && nowMs - updatedAtMs <= DAY_MS;
}

/** 一家根卡只留最新那张。后来通过或已停的整家不算。 */
function currentCards(
  cards: readonly HomeGlanceCard[],
  pausedProjects: readonly string[]
): HomeGlanceCard[] {
  const paused = new Set(
    pausedProjects.map((project) => project.trim().toLowerCase()).filter(Boolean)
  );
  const active = cards.filter((card) => !paused.has((card.project ?? '').trim().toLowerCase()));
  return latestWfCards(active, (card) => card.updatedAtMs ?? 0).filter(
    (card) => !isPassed(card) && !isStopped(card)
  );
}

/**
 * 要你定 / 在跑 / 没过+没验全。三项都是 0 时不排三行。
 * brain（主脑泳道计数）存在时：「要你定」「在跑」只算主脑台账里等长官 / 进行中的，
 * 旧流程卡不再混进这两个数；「要你定」的每一件逐行列在 needsYouItems 里。
 * brain 为 null（没台账、一条都没有、旧数据）时按旧逻辑混合显示。
 */
export function buildHomeGlance({
  brain,
  cards,
  nowMs,
  pausedProjects = [],
}: {
  brain: BrainLaneCounts | null;
  cards: readonly HomeGlanceCard[];
  nowMs: number;
  pausedProjects?: readonly string[];
}): HomeGlanceModel {
  const decide: GlanceEntry[] = [];
  const run: GlanceEntry[] = [];
  const miss: GlanceEntry[] = [];
  if (brain) {
    for (const task of brain.needsYou) {
      decide.push({ title: task.title, updatedAtMs: timeOf(task.updatedAt), rank: 0 });
    }
    for (const task of brain.running) {
      run.push({ title: task.title, updatedAtMs: timeOf(task.updatedAt), rank: 0 });
    }
  }
  for (const card of currentCards(cards, pausedProjects)) {
    const entry = { title: card.title, updatedAtMs: card.updatedAtMs ?? 0, rank: 0 };
    const activityMs = Math.max(entry.updatedAtMs, card.lastOutputAtMs ?? 0);
    if (isShelvedFailure(card, activityMs / 1000, nowMs / 1000)) continue;
    const waiting = card.tone === 'wait';
    if (!waiting && !isFresh(entry.updatedAtMs, nowMs)) continue;
    if (card.running || card.tone === 'run') {
      if (!brain) run.push(entry);
      continue;
    }
    if (waiting) {
      if (!brain) decide.push(entry);
      continue;
    }
    if (card.tone === 'bad') {
      miss.push(entry);
      continue;
    }
    if (card.tone === 'warn' || card.unverified) {
      miss.push({ ...entry, rank: 1 });
    }
  }
  if (!decide.length && !run.length && !miss.length) return { kind: 'clear' };
  return {
    kind: 'rows',
    rows: [
      { id: 'decide', count: decide.length, title: headline(decide) },
      { id: 'run', count: run.length, title: headline(run) },
      { id: 'miss', count: miss.length, title: headline(miss) },
    ],
    needsYouItems: brain
      ? sortBrainNeedsYou(brain.needsYou, new Date(nowMs)).map((task) => ({
          id: task.id,
          title: task.title,
          deadline: task.deadline,
          note: task.note,
          product: task.product,
        }))
      : [],
  };
}

export function MobileHomeGlance({
  model,
  onOpen,
}: {
  model: HomeGlanceModel;
  onOpen: (row: HomeGlanceRow['id']) => void;
}) {
  const { t } = useTranslation();
  if (model.kind === 'clear') {
    return (
      <section className="mobile-home-glance" data-home-glance>
        <p className="mobile-action-empty" data-home-glance-empty>
          {t('mobile.home.glance.clear', 'Nothing needs you right now.')}
        </p>
      </section>
    );
  }
  return (
    <section className="mobile-home-glance" data-home-glance>
      {model.rows.map((row) => (
        <button
          key={row.id}
          type="button"
          data-home-glance-row={row.id}
          onClick={() => onOpen(row.id)}
        >
          <span data-home-glance-label>{glanceLabel(t, row)}</span>
          {row.title ? <span data-home-glance-title>{row.title}</span> : null}
        </button>
      ))}
      {model.needsYouItems.length ? (
        <div data-needs-you-list>
          {model.needsYouItems.map((item) => (
            <div key={item.id} data-needs-you-item={item.id}>
              <div className="mobile-needs-you-head">
                <span data-needs-you-title className="mobile-needs-you-title">{item.title}</span>
                {item.deadline ? (
                  <span data-needs-you-deadline className="mobile-needs-you-deadline">
                    期限 {item.deadline}
                  </span>
                ) : null}
              </div>
              {item.note ? (
                <p data-needs-you-note className="mobile-needs-you-note">
                  {item.note}
                </p>
              ) : null}
              {item.product ? (
                <p data-needs-you-product className="mobile-needs-you-product">
                  {t('mobile.home.glance.productAt', '成品在哪：{{where}}', { where: item.product })}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/** 雷达在上，一眼在下。有卡片时也不拿一眼替换卡片。 */
export function MobileHomeFeed({
  cards,
  now,
  sync,
  glance,
  onOpenCard,
  onHandToBrain,
  onOpenGlance,
  glanceStatus,
}: {
  cards: RadarHomeCard[];
  now: number;
  sync: RadarSync;
  glance: HomeGlanceModel;
  onOpenCard: (card: RadarHomeCard) => void;
  onHandToBrain: (sentence: string) => void;
  onOpenGlance: (row: HomeGlanceRow['id']) => void;
  glanceStatus?: ReactNode;
}) {
  return (
    <div data-home-feed>
      <RadarHomeList
        cards={cards}
        now={now}
        sync={sync}
        needsYouCount={
          glance.kind === 'rows' ? glance.rows.find((row) => row.id === 'decide')?.count ?? 0 : 0
        }
        onOpen={onOpenCard}
        onHandToBrain={onHandToBrain}
      />
      {glanceStatus}
      <MobileHomeGlance model={glance} onOpen={onOpenGlance} />
    </div>
  );
}
