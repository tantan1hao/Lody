import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { BrainTask } from '../jiangong/brain-tasks';

export type MobileHomeItem = { id: string; title: string; description: string; url?: string };
export type MobileWfHomeItem = MobileHomeItem & {
  tone: string;
  status?: string;
  updatedAt: number;
};
export type MobileHomeCard = { kind: 'decisions' | 'radar' | 'activity'; items: MobileHomeItem[] };

export function buildMobileHomeCards({
  wfCards,
  brainTasks,
  radar,
  recentSince,
  now,
}: {
  wfCards: MobileWfHomeItem[];
  brainTasks: BrainTask[];
  radar: MobileHomeItem[];
  recentSince: number;
  now: number;
}): MobileHomeCard[] {
  const decisions = [
    ...wfCards.filter((card) => card.tone === 'wait'),
    ...brainTasks
      .filter((task) => task.status === '等长官')
      .map((task) => ({
        id: task.id,
        title: task.title,
        description: task.note ?? task.status,
      })),
  ];
  const activity = wfCards.filter((card) => {
    if (card.tone === 'run') return true;
    const finished =
      card.tone === 'ok' ||
      card.tone === 'bad' ||
      card.tone === 'warn' ||
      card.status === 'stopped';
    const updatedAt = card.updatedAt * 1000;
    return finished && updatedAt >= recentSince && updatedAt <= now;
  });
  return [
    { kind: 'decisions' as const, items: decisions },
    { kind: 'radar' as const, items: radar },
    { kind: 'activity' as const, items: activity },
  ].filter((card) => card.items.length > 0);
}

export function MobileHomeCards({
  cards,
  onOpen,
}: {
  cards: MobileHomeCard[];
  onOpen: (card: MobileHomeCard) => void;
}) {
  const { t } = useTranslation();
  const titles = {
    decisions: t('mobile.action.decisions', 'Decisions for you'),
    radar: t('mobile.action.radar', 'Valuable radar updates'),
    activity: t('mobile.action.activity', 'Running and recently finished'),
  };
  if (!cards.length)
    return (
      <p className="mobile-action-empty px-1 py-10 text-center text-[15px] text-muted-foreground">
        {t('mobile.action.empty', 'Nothing needs your attention right now.')}
      </p>
    );
  return (
    <div className="flex flex-col gap-3">
      {cards.map((card) => {
        const tone = card.kind === 'decisions' ? 'wait' : card.kind === 'radar' ? 'radar' : 'run';
        return (
          <article
            key={card.kind}
            data-mobile-action-card={card.kind}
            data-mobile-card-tone={tone}
            className="mobile-glass-card mobile-action-card relative rounded-[28px] border p-4"
          >
            <span
              aria-hidden="true"
              data-mobile-card-icon={card.kind}
              data-mobile-card-art={card.kind}
              className="mobile-card-art absolute right-4 top-3.5"
            >
              <CardArt kind={card.kind} />
            </span>
            <h2 className="pr-10 text-[17px] font-semibold tracking-tight">{titles[card.kind]}</h2>
            <p className="mb-3 mt-2.5 line-clamp-3 min-h-10 text-[14px] leading-5 text-muted-foreground">
              {card.items
                .slice(0, 3)
                .map((item) =>
                  item.description && item.description !== item.title
                    ? `${item.title} · ${item.description}`
                    : item.title
                )
                .join(' / ')}
            </p>
            <button
              type="button"
              data-mobile-card-action={card.kind === 'activity' ? 'open' : 'view'}
              className="mobile-action-button min-h-11 w-full rounded-full border text-sm font-semibold"
              onClick={() => onOpen(card)}
            >
              {card.kind === 'activity'
                ? t('mobile.action.open', 'Open')
                : t('mobile.action.view', 'Take a look')}
            </button>
          </article>
        );
      })}
    </div>
  );
}

/* 导航卡右上角用彩色立体小图标（参考图里的 3D emoji 风格），
   不用单色线框。纯 CSS + 渐变画出，避免引入图片资源。 */
const ART_GRADIENTS = {
  decisions: ['#ffd60a', '#ff9f0a', '#ff6b35'],
  radar: ['#64d2ff', '#0a84ff', '#5e5ce6'],
  activity: ['#a8e063', '#34c759', '#30b0c7'],
} as const;

function CardArt({ kind }: { kind: 'decisions' | 'radar' | 'activity' }) {
  const [light, mid, deep] = ART_GRADIENTS[kind];
  const id = useId();
  return (
    <svg viewBox="0 0 40 40" className="size-9" focusable="false">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0.6" y2="1">
          <stop offset="0%" stopColor={light} />
          <stop offset="55%" stopColor={mid} />
          <stop offset="100%" stopColor={deep} />
        </linearGradient>
        <radialGradient id={`${id}-gloss`} cx="0.3" cy="0.2" r="0.55">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.85" />
          <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
      </defs>
      {kind === 'decisions' ? (
        <>
          <path d="M20 4.5a15.5 15.5 0 1 1 0 31 15.5 15.5 0 0 1 0-31Z" fill={`url(#${id})`} />
          <path
            d="M20 10.5v10l6.5 3.8"
            fill="none"
            stroke="#fff"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M20 4.5a15.5 15.5 0 1 1 0 31 15.5 15.5 0 0 1 0-31Z" fill={`url(#${id}-gloss)`} />
        </>
      ) : kind === 'radar' ? (
        <>
          <circle cx="20" cy="20" r="15.5" fill={`url(#${id})`} />
          <circle
            cx="20"
            cy="20"
            r="10"
            fill="none"
            stroke="#fff"
            strokeOpacity="0.65"
            strokeWidth="1.8"
          />
          <circle
            cx="20"
            cy="20"
            r="5"
            fill="none"
            stroke="#fff"
            strokeOpacity="0.65"
            strokeWidth="1.8"
          />
          <path d="M20 20 30 12" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" />
          <circle cx="27.5" cy="14" r="2.6" fill="#fff" />
          <circle cx="20" cy="20" r="15.5" fill={`url(#${id}-gloss)`} />
        </>
      ) : (
        <>
          <rect x="5" y="5" width="30" height="30" rx="9" fill={`url(#${id})`} />
          <path
            d="M13 21.5 18 26.5 27.5 15"
            fill="none"
            stroke="#fff"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <rect x="5" y="5" width="30" height="30" rx="9" fill={`url(#${id}-gloss)`} />
        </>
      )}
    </svg>
  );
}
