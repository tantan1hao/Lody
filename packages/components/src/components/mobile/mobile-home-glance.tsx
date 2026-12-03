import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { BrainTask } from '../jiangong/brain-tasks';
import { timeOf } from '../jiangong/brain-tasks';
import type { RadarHomeCard, RadarSync } from './mobile-radar-cards';
import { RadarHomeList } from './mobile-radar-list';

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

export type HomeGlanceModel = { kind: 'clear' } | { kind: 'rows'; rows: HomeGlanceRow[] };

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

function cardIndex(cards: readonly HomeGlanceCard[]): Map<string, HomeGlanceCard> {
  const byId = new Map<string, HomeGlanceCard>();
  for (const card of cards) {
    const id = card.id?.trim();
    if (!id) continue;
    byId.set(id, card);
    byId.set(id.toLowerCase(), card);
  }
  return byId;
}

/** 顺着 of 走到根卡。of 指向的卡不在列表里时，那个卡号就是根。 */
function rootOf(card: HomeGlanceCard, byId: Map<string, HomeGlanceCard>): string {
  const seen = new Set<string>();
  let current: HomeGlanceCard | undefined = card;
  let root = card.id?.trim() || '';
  while (current) {
    const id = current.id?.trim() ?? '';
    if (id) {
      if (seen.has(id.toLowerCase())) break;
      seen.add(id.toLowerCase());
      root = id;
    }
    const parentId = current.of?.trim();
    if (!parentId || seen.has(parentId.toLowerCase())) break;
    root = parentId;
    current = byId.get(parentId) ?? byId.get(parentId.toLowerCase());
    if (!current) break;
  }
  return root.toLowerCase();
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
  const byId = cardIndex(active);
  const families = new Map<string, HomeGlanceCard[]>();
  active.forEach((card, index) => {
    const key = card.id?.trim() ? rootOf(card, byId) : `anon:${index}`;
    const list = families.get(key);
    if (list) list.push(card);
    else families.set(key, [card]);
  });
  const current: HomeGlanceCard[] = [];
  for (const family of families.values()) {
    const latest = [...family].sort(
      (a, b) =>
        (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0) || (a.id ?? '').localeCompare(b.id ?? '')
    )[0];
    if (!latest || isPassed(latest) || isStopped(latest)) continue;
    current.push(latest);
  }
  return current;
}

/** 要你定 / 在跑 / 没过+没验全。三项都是 0 时不排三行。 */
export function buildHomeGlance({
  brainTasks,
  cards,
  nowMs,
  pausedProjects = [],
}: {
  brainTasks: readonly BrainTask[];
  cards: readonly HomeGlanceCard[];
  nowMs: number;
  pausedProjects?: readonly string[];
}): HomeGlanceModel {
  const decide: GlanceEntry[] = [];
  const run: GlanceEntry[] = [];
  const miss: GlanceEntry[] = [];
  for (const task of brainTasks) {
    const updatedAtMs = timeOf(task.updatedAt);
    const entry = { title: task.title, updatedAtMs, rank: 0 };
    if (task.status === '等长官') decide.push(entry);
    else if (task.status === '进行中' && isFresh(updatedAtMs, nowMs)) run.push(entry);
  }
  for (const card of currentCards(cards, pausedProjects)) {
    const entry = { title: card.title, updatedAtMs: card.updatedAtMs ?? 0, rank: 0 };
    const waiting = card.tone === 'wait';
    if (!waiting && !isFresh(entry.updatedAtMs, nowMs)) continue;
    if (card.running || card.tone === 'run') {
      run.push(entry);
      continue;
    }
    if (waiting) {
      decide.push(entry);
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
}: {
  cards: RadarHomeCard[];
  now: number;
  sync: RadarSync;
  glance: HomeGlanceModel;
  onOpenCard: (card: RadarHomeCard) => void;
  onHandToBrain: (sentence: string) => void;
  onOpenGlance: (row: HomeGlanceRow['id']) => void;
}) {
  return (
    <div data-home-feed>
      <RadarHomeList
        cards={cards}
        now={now}
        sync={sync}
        onOpen={onOpenCard}
        onHandToBrain={onHandToBrain}
      />
      <MobileHomeGlance model={glance} onOpen={onOpenGlance} />
    </div>
  );
}
