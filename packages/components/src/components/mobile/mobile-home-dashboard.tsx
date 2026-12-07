import { useCallback, useEffect, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { workspaceMetaSyncBytesAtom } from '@/atoms/control-connection';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { useRouter } from '@tanstack/react-router';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { currentWorkspaceSlugAtom } from '@/atoms';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useStableNow } from '@/hooks/use-stable-now';
import { BoardFreshness, BoardSyncingText, boardSyncingAtom } from '../jiangong/board-freshness';
import { brainLaneCounts, pickBrainTasks } from '../jiangong/brain-tasks';
import { useJiangong, type CardItem, type ProjectGroup } from '../jiangong/jiangong-view';
import { mobileGreeting, shanghaiHour } from './mobile-patch-1202';
import { pickRadarHome, type RadarHomeCard } from './mobile-radar-cards';
import { buildHomeGlance, MobileHomeFeed, type HomeGlanceCard } from './mobile-home-glance';

function glanceCards(groups: readonly ProjectGroup[]): HomeGlanceCard[] {
  const out: HomeGlanceCard[] = [];
  const walk = (items: readonly CardItem[], itemProject: string) => {
    for (const item of items) {
      const wf = item.main.wf;
      if (!wf.stub) {
        out.push({
          id: item.card,
          tone: item.tone,
          title: wf.title || wf.goal || item.card,
          updatedAtMs: item.updatedAt > 0 ? item.updatedAt * 1000 : 0,
          lastOutputAtMs: (wf.lastOutputAt ?? 0) * 1000,
          unverified: wf.unverified === true,
          running: item.running,
          project: itemProject,
          status: wf.status,
          label: wf.label,
          of: wf.of,
        });
      }
      if (item.children.length) walk(item.children, itemProject);
    }
  };
  for (const group of groups) walk(group.cards, group.project);
  return out;
}

export function MobileHomeDashboard({
  onHandToBrain,
  onContentReady,
}: {
  onHandToBrain: (sentence: string) => void;
  onContentReady?: (ready: boolean) => void;
}) {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const downloaded = useAtomValue(workspaceMetaSyncBytesAtom);
  const downloadStatus = downloaded > 0 && (
    <span role="status" aria-live="polite" data-meta-sync-bytes={downloaded}>
      {t('jiangong.dataSyncDownloaded', 'Syncing… {{amount}} downloaded', {
        amount: new Intl.NumberFormat(toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language), {
          style: 'unit',
          unit: 'megabyte',
          maximumFractionDigits: 1,
        }).format(downloaded / 1_000_000),
      })}
    </span>
  );
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const syncing = useAtomValue(boardSyncingAtom);
  const { machines, isLoading } = useVisibleMachineMetas({ includeMachineFlock: false });
  useEffect(() => onContentReady?.(!syncing && !isLoading), [isLoading, onContentReady, syncing]);
  const machineMeta = useAtomValue(machineMetaCacheAtom);
  const { projectGroups, holds } = useJiangong();
  const now = useStableNow().getTime();
  const radar = useMemo(() => {
    const visibleMeta = Object.values(machineMeta).filter((meta) => machines.has(meta.id));
    return pickRadarHome(visibleMeta, now);
  }, [machines, machineMeta, now]);
  const brain = useMemo(() => pickBrainTasks(Object.values(machineMeta)), [machineMeta]);
  const glance = useMemo(
    () =>
      buildHomeGlance({
        brain: brainLaneCounts(brain, now),
        cards: glanceCards(projectGroups),
        nowMs: now,
        pausedProjects: holds.map((hold) => hold.project),
      }),
    [projectGroups, holds, brain, now]
  );
  const greeting = mobileGreeting(shanghaiHour(new Date(now)));
  const openCard = (card: RadarHomeCard) => {
    if (!card.url || typeof window === 'undefined') return;
    window.open(card.url, '_blank', 'noopener,noreferrer');
  };
  const openJiangong = useCallback(
    (row: 'decide' | 'run' | 'miss') => {
      if (!workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/jiangong',
        params: { workspaceName: workspaceSlug },
        search: { glance: row },
      });
    },
    [router, workspaceSlug]
  );
  return (
    <section className="mobile-action-overview relative px-5 pb-6 pt-5">
      <h1 className="mobile-action-greeting text-[30px] font-semibold leading-tight tracking-tight">
        {greeting.title}
      </h1>
      {syncing || isLoading ? (
        <div data-home-feed>
          <p className="mobile-action-empty mobile-radar-empty">
            <BoardSyncingText />
          </p>
          <section className="mobile-home-glance" data-home-glance>
            <p className="mobile-action-empty">{downloadStatus || <BoardSyncingText />}</p>
          </section>
        </div>
      ) : (
        <MobileHomeFeed
          cards={radar.cards}
          now={now}
          sync={radar.sync}
          glance={glance}
          onOpenCard={openCard}
          onHandToBrain={onHandToBrain}
          onOpenGlance={openJiangong}
          glanceStatus={
            downloadStatus || <BoardFreshness machines={Object.values(machineMeta)} now={now} />
          }
        />
      )}
    </section>
  );
}
