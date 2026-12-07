import type { MachineMeta, SessionMeta, WfCardMeta } from '@lody/shared';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { extractWfCardIds } from '@/lib/wf-card-ids';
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
  const ids = extractWfCardIds([session.title], 2);
  if (ids.length !== 1) return undefined;
  return board.find((card) => card.card.toLowerCase() === ids[0]);
}

function priority(card: WfOwnerCandidate): number {
  if (card.running) return 0;
  if (card.main.wf.kind === '验收' || card.main.wf.of) return 2;
  return 1;
}

export function findWfOwnerSession(
  cards: readonly WfOwnerCandidate[],
  excludedIds?: ReadonlySet<string>
): string | undefined {
  const sorted = [...cards].sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
  for (const card of sorted) {
    const id = card.sessionIds.find((id) => !id.startsWith('wf-card-') && !excludedIds?.has(id));
    if (id) return id;
  }
  return undefined;
}

export function TalkToOwnerButton({
  sessionId,
  onOpen,
  className,
  onOpenTask,
  taskOpensSession,
  unavailableReason,
}: {
  sessionId?: string | null;
  onOpen: (id: string) => void;
  className?: string;
  onOpenTask?: () => void;
  taskOpensSession?: boolean;
  unavailableReason?: string;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-haspopup={onOpenTask && !taskOpensSession ? 'dialog' : undefined}
      onClick={(event) => {
        event.stopPropagation();
        if (onOpenTask) onOpenTask();
        else if (sessionId) onOpen(sessionId);
        else
          toast.message(unavailableReason ?? t('jiangong.ownerUnavailable', '负责人会话还未同步'), {
            id: 'jiangong-owner-unavailable',
          });
      }}
      className={cn(
        'min-h-11 max-w-[40%] shrink-0 px-2 text-xs text-primary hover:underline',
        className
      )}
    >
      {t('jiangong.findOwner', '找负责人')}
    </button>
  );
}
