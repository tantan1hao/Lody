import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { BrainTask } from '../jiangong/brain-tasks';
import { timeOf } from '../jiangong/brain-tasks';
import type { RadarHomeCard, RadarSync } from './mobile-radar-cards';
import { RadarHomeList } from './mobile-radar-list';

const TITLE_LIMIT = 16;

export type HomeGlanceCard = {
  tone: string;
  title: string;
  updatedAtMs?: number;
  unverified?: boolean;
  running?: boolean;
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

/** 要你定 / 在跑 / 没过+没验全。三项都是 0 时不排三行。 */
export function buildHomeGlance({
  brainTasks,
  cards,
}: {
  brainTasks: readonly BrainTask[];
  cards: readonly HomeGlanceCard[];
}): HomeGlanceModel {
  const decide: GlanceEntry[] = [];
  const run: GlanceEntry[] = [];
  const miss: GlanceEntry[] = [];
  for (const task of brainTasks) {
    const entry = { title: task.title, updatedAtMs: timeOf(task.updatedAt), rank: 0 };
    if (task.status === '等长官') decide.push(entry);
    else if (task.status === '进行中') run.push(entry);
  }
  for (const card of cards) {
    const entry = { title: card.title, updatedAtMs: card.updatedAtMs ?? 0, rank: 0 };
    if (card.running || card.tone === 'run') {
      run.push(entry);
      continue;
    }
    if (card.tone === 'wait') {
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
  onOpen: () => void;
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
        <button key={row.id} type="button" data-home-glance-row={row.id} onClick={onOpen}>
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
  onOpenGlance: () => void;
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
