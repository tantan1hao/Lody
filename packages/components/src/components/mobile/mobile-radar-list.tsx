import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { RadarEmptyState, RadarHomeCard, RadarSync } from './mobile-radar-cards';
import { radarBrainSentence, radarClock, radarEmptyState } from './mobile-radar-cards';

function radarEmptyText(t: TFunction, empty: RadarEmptyState): string {
  switch (empty.kind) {
    case 'never':
      return t('mobile.home.radar.never', 'Radar is not connected yet. Open the supervisor board.');
    case 'watching':
      return t('mobile.home.radar.watching', 'Radar is watching. Nothing needs you right now.');
    case 'watchingAt':
      return t(
        'mobile.home.radar.watchingAt',
        'Radar is watching. Nothing needs you right now. Last sync {{time}}.',
        { time: empty.time }
      );
    case 'stale':
      return t('mobile.home.radar.stale', 'Radar has not updated for {{hours}} hours.', {
        hours: empty.hours,
      });
  }
}

/**
 * 雷达没卡片时的空态。有等长官的事（needsYouCount > 0）时不说「暂时没有
 * 要你看的」：同一屏下面就是「要你处理 N」，两句打架；只报雷达自己的状态。
 */
function radarEmptyTextQuiet(
  t: TFunction,
  empty: RadarEmptyState,
  needsYouCount: number
): string {
  if (needsYouCount <= 0) return radarEmptyText(t, empty);
  switch (empty.kind) {
    case 'watchingAt':
      return t('mobile.home.radar.watchingBusyAt', '雷达在正常盯 · 最近同步 {{time}}', {
        time: empty.time,
      });
    case 'watching':
      return t('mobile.home.radar.watchingBusy', '雷达在正常盯');
    default:
      return radarEmptyText(t, empty);
  }
}

const KIND_LABEL: Record<RadarHomeCard['sourceKind'], string> = {
  group: '飞书群',
  dm: '私信',
  doc: '文档',
  meeting: '会议',
};

export function RadarHomeList({
  cards,
  now,
  onOpen,
  onHandToBrain,
  sync = 'never',
  needsYouCount = 0,
}: {
  cards: RadarHomeCard[];
  now: number;
  onOpen: (card: RadarHomeCard) => void;
  onHandToBrain: (sentence: string) => void;
  /** 机器信息上 radarCards 的生成时间。没传就按还没连上。 */
  sync?: RadarSync;
  /** 主脑泳道里等长官的条数。空态文案避开「没有要你看的」，不跟它打架。 */
  needsYouCount?: number;
}) {
  const { t } = useTranslation();
  if (!cards.length) {
    const empty = radarEmptyState(sync, now);
    return (
      <p
        className="mobile-action-empty mobile-radar-empty"
        data-radar-sync={empty.stale ? 'stale' : sync === 'never' ? 'never' : 'quiet'}
      >
        {radarEmptyTextQuiet(t, empty, needsYouCount)}
      </p>
    );
  }
  return (
    <div className="mobile-radar-list" role="list">
      {cards.map((card) => {
        const place = [card.who, card.where].filter(Boolean).join(' · ');
        const clock = radarClock(card.sentAt, now, card.timeKnown !== false);
        return (
          <div key={card.id} className="mobile-radar-row" data-radar-card={card.id} role="listitem">
            <button
              type="button"
              className="mobile-radar-open"
              data-mobile-card-action="open"
              onClick={() => onOpen(card)}
            >
              <span
                aria-hidden="true"
                data-mobile-card-icon={card.sourceKind}
                data-source-kind={card.sourceKind}
                className="mobile-radar-kind"
                title={KIND_LABEL[card.sourceKind]}
              >
                <KindMark kind={card.sourceKind} />
              </span>
              <span className="mobile-radar-copy">
                <span className="mobile-radar-meta">
                  <span className="mobile-radar-place">{place || KIND_LABEL[card.sourceKind]}</span>
                  {card.count && card.count > 1 ? (
                    <span className="mobile-radar-count">{card.count} 条</span>
                  ) : null}
                  {clock ? <span className="mobile-radar-time">{clock}</span> : null}
                </span>
                <span className="mobile-radar-action">{card.action}</span>
              </span>
            </button>
            <button
              type="button"
              className="mobile-radar-brain"
              data-mobile-card-action="brain"
              aria-label="交给主脑"
              onClick={() => onHandToBrain(radarBrainSentence(card))}
            >
              <BrainMark />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function KindMark({ kind }: { kind: RadarHomeCard['sourceKind'] }) {
  if (kind === 'dm') {
    return (
      <svg viewBox="0 0 16 16" focusable="false">
        <path d="M3 3.5h10v7H8l-3 2.5V10.5H3v-7Z" />
      </svg>
    );
  }
  if (kind === 'doc') {
    return (
      <svg viewBox="0 0 16 16" focusable="false">
        <path d="M4 2.5h5l3 3V13.5H4v-11Z" />
        <path d="M9 2.5V6h3" />
      </svg>
    );
  }
  if (kind === 'meeting') {
    return (
      <svg viewBox="0 0 16 16" focusable="false">
        <circle cx="8" cy="6" r="2.2" />
        <path d="M3.5 13.2c.6-2 2.3-3 4.5-3s3.9 1 4.5 3" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" focusable="false">
      <path d="M2.5 11.5 8 3.5l5.5 8H2.5Z" />
      <circle cx="8" cy="9" r="1" />
    </svg>
  );
}

function BrainMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M5 13.5h6M8 13.5V11M4.2 8.2a3.2 3.2 0 0 1 7.6 0c.8.2 1.4.9 1.4 1.8 0 1-.8 1.8-1.8 1.8H4.6c-1 0-1.8-.8-1.8-1.8 0-.9.6-1.6 1.4-1.8Z" />
    </svg>
  );
}
