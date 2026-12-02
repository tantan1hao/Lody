import { useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useStableNow } from '@/hooks/use-stable-now';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/ui/dialog';
import { flattenCards, useJiangong } from '../jiangong/jiangong-view';
import { pickBrainTasks } from '../jiangong/brain-tasks';
import { buildMobileHomeCards, MobileHomeCards } from './mobile-home-cards';
import { mobileGreeting } from './mobile-patch-1202';
import { pickRadarCards } from './mobile-radar-cards';

export function MobileHomeDashboard({ onBoardOpen }: { onBoardOpen: () => void }) {
  const { t } = useTranslation();
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const machineMeta = useAtomValue(machineMetaCacheAtom);
  const { groups, openSession } = useJiangong();
  const now = useStableNow().getTime();
  const [radarOpen, setRadarOpen] = useState(false);
  const cards = useMemo(() => {
    const visibleMeta = Object.values(machineMeta).filter((meta) => machines.has(meta.id));
    return buildMobileHomeCards({
      wfCards: groups
        .flatMap((group) => flattenCards(group.cards))
        .map((card) => ({
          id: card.main.session.id,
          title: card.main.wf.title || card.main.wf.goal || card.card,
          description: card.main.wf.label ?? card.main.wf.goal ?? card.main.wf.status ?? '',
          status: card.main.wf.status,
          tone: card.tone,
          updatedAt: card.updatedAt,
        })),
      brainTasks: pickBrainTasks(visibleMeta)?.tasks ?? [],
      radar: pickRadarCards(visibleMeta),
      now,
      recentSince: now - 24 * 60 * 60 * 1000,
    });
  }, [groups, machines, machineMeta, now]);
  const radar = cards.find((card) => card.kind === 'radar');
  const greeting = mobileGreeting(new Date(now).getHours());
  return (
    <section className="mobile-action-overview relative px-5 pb-6 pt-5">
      <h1 className="mobile-action-greeting text-[30px] font-semibold leading-tight tracking-tight">
        {greeting.title}
      </h1>
      <p className="mobile-action-subtitle mb-5 mt-1 text-[15px]">{greeting.subtitle}</p>
      <MobileHomeCards
        cards={cards}
        onOpen={(card) => {
          if (card.kind === 'radar') {
            setRadarOpen(true);
          } else if (
            card.kind === 'activity' &&
            card.items.length === 1 &&
            !card.items[0].id.startsWith('wf-card-')
          ) {
            openSession(card.items[0].id);
          } else {
            onBoardOpen();
          }
        }}
      />
      {radar ? (
        <Dialog open={radarOpen} onOpenChange={setRadarOpen}>
          <DialogContent className="max-h-[80dvh] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-[28px]">
            <DialogTitle>{t('mobile.action.radar', 'Valuable radar updates')}</DialogTitle>
            <DialogDescription className="sr-only">
              {t('mobile.action.radarRecent', 'Recent radar notifications')}
            </DialogDescription>
            <ul className="divide-y divide-border">
              {radar.items.map((item) => (
                <li key={item.id} className="space-y-1 break-words py-3">
                  <h3 className="font-semibold">
                    {item.url ? (
                      <a href={item.url} target="_blank" rel="noreferrer" className="underline">
                        {item.title}
                      </a>
                    ) : (
                      item.title
                    )}
                  </h3>
                  {item.description ? (
                    <p className="text-sm leading-5 text-muted-foreground">{item.description}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </DialogContent>
        </Dialog>
      ) : null}
    </section>
  );
}
