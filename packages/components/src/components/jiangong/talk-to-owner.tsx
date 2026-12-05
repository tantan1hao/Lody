import type { MachineMeta, SessionMeta, WfCardMeta } from '@lody/shared';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { extractWfCardIdsFromText } from '@/lib/wf-card-mentions';
import type { CardItem } from './jiangong-view';

type SyncedWfCard = WfCardMeta & { session?: string };
type WfOwnerCandidate = Pick<CardItem, 'running' | 'updatedAt' | 'sessionIds'> & {
  main: { wf: Pick<WfCardMeta, 'kind' | 'of'> };
};

export function syncedWfCards(machine: MachineMeta): SyncedWfCard[] {
  const board = (machine as MachineMeta & { wfBoard?: { cards?: SyncedWfCard[] } }).wfBoard;
  return Array.isArray(board?.cards)
    ? board.cards.filter((card) => typeof card?.card === 'string')
    : [];
}

export function resolveWfOwnerCard(
  session: Pick<SessionMeta, 'id' | 'acpSessionId' | 'title'>,
  board: readonly SyncedWfCard[]
): WfCardMeta | undefined {
  const synced = board.find(
    (card) => card.session && (card.session === session.id || card.session === session.acpSessionId)
  );
  if (synced || !session.title) return synced;
  const ids = extractWfCardIdsFromText(session.title, 2);
  if (ids.length !== 1) return undefined;
  return board.find((card) => card.card.toLowerCase() === ids[0]);
}

function priority(card: WfOwnerCandidate): number {
  if (card.running) return 0;
  if (card.main.wf.kind === '验收' || card.main.wf.of) return 2;
  return 1;
}

export function findWfOwnerSession(cards: readonly WfOwnerCandidate[]): string | undefined {
  const sorted = [...cards].sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
  for (const card of sorted) {
    const id = card.sessionIds.find((id) => !id.startsWith('wf-card-'));
    if (id) return id;
  }
  return undefined;
}

export function TalkToOwnerButton({
  sessionId,
  onOpen,
  className,
}: {
  sessionId?: string | null;
  onOpen: (id: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      disabled={!sessionId}
      title={sessionId ? undefined : t('jiangong.ownerUnavailable', '负责人会话还未同步')}
      onClick={(event) => {
        event.stopPropagation();
        if (sessionId) onOpen(sessionId);
      }}
      className={cn(
        'min-h-11 shrink-0 whitespace-nowrap px-2 text-xs text-primary enabled:hover:underline disabled:text-muted-foreground',
        className
      )}
    >
      {t('jiangong.findOwner', '找负责人')}
    </button>
  );
}
