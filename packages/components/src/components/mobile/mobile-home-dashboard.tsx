import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useStableNow } from '@/hooks/use-stable-now';
import { flattenCards, useJiangong } from '../jiangong/jiangong-view';
import { pickBrainTasks } from '../jiangong/brain-tasks';
import { buildMobileHomeCards, MobileHomeCards } from './mobile-home-cards';
import { pickRadarCards } from './mobile-radar-cards';

export function MobileHomeDashboard({
  onBoardOpen,
  onRadarOpen,
}: {
  onBoardOpen?: () => void;
  onRadarOpen?: () => void;
}) {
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
      radar: pickRadarCards(machines.values()),
      now,
      recentSince: now - 24 * 60 * 60 * 1000,
    });
  }, [groups, machines, now]);
  return (
    <section className="mobile-action-overview relative px-5 pb-6 pt-4">
      <div aria-hidden="true" className="mobile-action-aurora" />
      <div className="relative">
        <p className="mobile-action-greeting pt-2 text-[30px] font-semibold leading-tight tracking-tight">
        {t('mobile.action.greeting', 'Hello, Commander')}
        </p>
        <p className="mobile-action-subtitle mb-6 mt-2 text-[15px] text-muted-foreground">
          {t('mobile.action.subtitle', '今晚想聊点什么呢？')}
        </p>
        <MobileHomeCards
          cards={cards}
          onOpen={(card) => {
            if (card.kind === 'radar') {
              onRadarOpen?.();
              return;
            }
            if (
              card.kind === 'activity' &&
              card.items.length === 1 &&
              !card.items[0].id.startsWith('wf-card-')
            ) {
              openSession(card.items[0].id);
            } else onBoardOpen?.();
          }}
        />
      </div>
    </section>
  );
}
