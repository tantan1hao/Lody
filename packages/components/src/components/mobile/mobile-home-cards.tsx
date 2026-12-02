import { BellRing, CircleCheck, Radar } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { BrainTask } from '../jiangong/brain-tasks';

export type MobileHomeItem = { id: string; title: string; description: string; url?: string };
export type MobileWfHomeItem = MobileHomeItem & { tone: string; updatedAt: number };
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
  const activity = wfCards.filter(
    (card) =>
      card.tone === 'run' ||
      (card.tone === 'ok' && card.updatedAt * 1000 >= recentSince && card.updatedAt * 1000 <= now)
  );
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
  const icons = { decisions: BellRing, radar: Radar, activity: CircleCheck };
  if (!cards.length)
    return (
      <p className="px-2 py-8 text-sm text-muted-foreground">
        {t('mobile.action.empty', 'Nothing needs your attention right now.')}
      </p>
    );
  return (
    <div className="flex flex-col gap-4">
      {cards.map((card) => {
        const Icon = icons[card.kind];
        return (
          <article
            key={card.kind}
            data-mobile-action-card={card.kind}
            className="mobile-glass-card mobile-action-card relative rounded-[28px] border p-5"
          >
            <Icon aria-hidden className="absolute right-5 top-5 h-5 w-5 text-muted-foreground" />
            <h2 className="pr-9 text-[18px] font-semibold tracking-tight">{titles[card.kind]}</h2>
            <p className="mb-4 mt-3 line-clamp-3 min-h-12 text-[14px] leading-6 text-muted-foreground">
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
              className="mobile-action-button min-h-11 w-full rounded-full border text-sm font-medium"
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
