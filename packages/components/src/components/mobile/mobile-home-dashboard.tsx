import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useStableNow } from '@/hooks/use-stable-now';
import { flattenCards, useJiangong } from '../jiangong/jiangong-view';
import { pickBrainTasks } from '../jiangong/brain-tasks';
import { buildMobileHomeCards, MobileHomeCards } from './mobile-home-cards';

export function MobileHomeDashboard({ onBoardOpen }: { onBoardOpen?: () => void }) {
  const { t } = useTranslation();
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const { groups, openSession } = useJiangong();
  const now = useStableNow().getTime();
  const cards = useMemo(() => {
    return buildMobileHomeCards({
      wfCards: groups
        .flatMap((group) => flattenCards(group.cards))
        .map((card) => ({
          id: card.main.session.id,
          title: card.main.wf.goal || card.card,
          description: card.main.wf.status ?? card.tone,
          tone: card.tone,
          updatedAt: card.updatedAt,
        })),
      brainTasks: pickBrainTasks(machines.values())?.tasks ?? [],
      radar: [],
      now,
      recentSince: now - 24 * 60 * 60 * 1000,
    });
  }, [groups, machines, now]);
  return (
    <section className="mobile-action-overview px-5 pb-6 pt-7">
      <p className="text-sm text-muted-foreground">
        {t('mobile.action.eyebrow', 'Your workspace, at a glance')}
      </p>
      <h1 className="mb-6 mt-2 text-[30px] font-semibold tracking-tight">
        {t('mobile.action.greeting', 'Hello, Commander')}
      </h1>
      <MobileHomeCards
        cards={cards}
        onOpen={(card) => {
          if (
            card.kind === 'activity' &&
            card.items.length === 1 &&
            !card.items[0].id.startsWith('wf-card-')
          ) {
            openSession(card.items[0].id);
          } else onBoardOpen?.();
        }}
      />
    </section>
  );
}
