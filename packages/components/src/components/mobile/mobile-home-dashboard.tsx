import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useStableNow } from '@/hooks/use-stable-now';
import { mobileGreeting, shanghaiHour } from './mobile-patch-1202';
import { pickRadarCards, type RadarHomeCard } from './mobile-radar-cards';
import { RadarHomeList } from './mobile-radar-list';

export function MobileHomeDashboard({
  onHandToBrain,
}: {
  onHandToBrain: (sentence: string) => void;
}) {
  const { machines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const machineMeta = useAtomValue(machineMetaCacheAtom);
  const now = useStableNow().getTime();
  const cards = useMemo(() => {
    const visibleMeta = Object.values(machineMeta).filter((meta) => machines.has(meta.id));
    return pickRadarCards(visibleMeta, now);
  }, [machines, machineMeta, now]);
  const greeting = mobileGreeting(shanghaiHour(new Date(now)));
  const openCard = (card: RadarHomeCard) => {
    if (!card.url || typeof window === 'undefined') return;
    window.open(card.url, '_blank', 'noopener,noreferrer');
  };
  return (
    <section className="mobile-action-overview relative px-5 pb-6 pt-5">
      <h1 className="mobile-action-greeting text-[30px] font-semibold leading-tight tracking-tight">
        {greeting.title}
      </h1>
      <RadarHomeList cards={cards} now={now} onOpen={openCard} onHandToBrain={onHandToBrain} />
    </section>
  );
}
