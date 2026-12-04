import { useCallback, useMemo, useState, type DragEvent } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { Brain, ChevronDown, ChevronUp, ExternalLink } from 'lucide-react';
import { toast } from 'sonner';
import type { SessionId, SessionMeta, WfCardMeta } from '@lody/shared';
import { machineMetaCacheAtom, sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { mainBrainSessionIdAtom } from '@/atoms/sidebar-state';
import { HARNESS_STYLE, TONE_STYLE, roleLabel } from '@/components/jiangong/jiangong-view';
import { resolveMainBrainSession } from '@/lib/main-brain-session';
import type { SessionNavigationTarget } from '@/lib/session-navigation';
import {
  clearWfCardDrag,
  pendingMainBrainCardDropAtom,
  writeWfCardDragData,
  type WfCardDragPayload,
} from '@/lib/wf-card-drag';
import {
  describeWfCardStatusNote,
  extractWfCardIdsFromText,
  resolveMentionedWfCards,
  type ResolvedWfCardMention,
} from '@/lib/wf-card-mentions';
import { cn } from '@/lib/utils';

function buildPayloadFromMention(item: ResolvedWfCardMention): WfCardDragPayload {
  return {
    cardId: item.cardId,
    title: item.wf.title,
    project: item.wf.project,
    status: item.wf.label ?? item.wf.status,
    goal: item.wf.goal,
    owner: item.wf.owner,
    model: item.wf.model,
    blocker: item.wf.blocker,
    sessionId: item.primarySessionId,
  };
}

function collectMachineBoardCards(machines: Record<string, unknown>): WfCardMeta[] {
  const out: WfCardMeta[] = [];
  for (const machine of Object.values(machines)) {
    const wfBoard = (machine as { wfBoard?: { cards?: unknown } } | null)?.wfBoard;
    if (!wfBoard || !Array.isArray(wfBoard.cards)) continue;
    for (const card of wfBoard.cards) {
      if (card && typeof (card as WfCardMeta).card === 'string') {
        out.push(card as WfCardMeta);
      }
    }
  }
  return out;
}

const InlineWfMentionCard = ({
  item,
  knownCards,
  verdictSessionId,
  mainBrainSessionId,
  onOpenSession,
}: {
  item: ResolvedWfCardMention;
  knownCards: readonly WfCardMeta[];
  verdictSessionId: SessionId | null;
  mainBrainSessionId: SessionId | null;
  onOpenSession?: (target: SessionNavigationTarget) => void;
}) => {
  const [expanded, setExpanded] = useState(false);
  const setPendingMainBrainCardDrop = useSetAtom(pendingMainBrainCardDropAtom);
  const style = TONE_STYLE[item.tone];
  const { wf } = item;
  const title = wf.title || wf.goal || item.cardId;
  const harnessBadgeStyle = wf.harness
    ? (HARNESS_STYLE[wf.harness] ?? 'bg-muted text-foreground/80')
    : '';
  const dragPayload = useMemo(() => buildPayloadFromMention(item), [item]);
  const statusNote = describeWfCardStatusNote(wf, Date.now(), knownCards);

  const handleOpenPrimary = useCallback(() => {
    if (item.noSession || !item.primarySessionId) {
      setExpanded((prev) => !prev);
      toast.message('这张卡在 Lody 里暂无独立会话', {
        description: '可能还在排队、已合并或由外部 CLI 执行；已展开任务详情。',
      });
      return;
    }
    if (onOpenSession) {
      onOpenSession({ sessionId: item.primarySessionId });
    }
  }, [item.noSession, item.primarySessionId, onOpenSession]);

  const handleSendToMainBrain = useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation();
      setPendingMainBrainCardDrop(dragPayload);
      if (mainBrainSessionId && onOpenSession) {
        onOpenSession({ sessionId: mainBrainSessionId });
      } else {
        toast.success(`已暂存任务卡 ${item.cardId}，点击左侧「主脑」即可载入对话`);
      }
    },
    [dragPayload, item.cardId, mainBrainSessionId, onOpenSession, setPendingMainBrainCardDrop]
  );

  const handleDragStart = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      writeWfCardDragData(event.dataTransfer, dragPayload);
    },
    [dragPayload]
  );

  return (
    <div
      data-wf-card-mention={item.cardId}
      draggable
      onDragStart={handleDragStart}
      onDragEnd={clearWfCardDrag}
      role="button"
      tabIndex={0}
      onClick={handleOpenPrimary}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          handleOpenPrimary();
        }
      }}
      title={
        item.primarySessionId
          ? `点击进入 ${item.cardId} 实时会话，或拖进「主脑」继续统筹`
          : `点击查看 ${item.cardId} 详情，或拖进「主脑」继续统筹`
      }
      className={cn(
        'group/wfcard relative flex cursor-pointer flex-col gap-1.5 overflow-hidden rounded-xl border border-border/75 bg-[#FAF8F4]/95 py-2.5 pl-4 pr-3 text-left shadow-[0_1px_2px_rgba(28,24,18,0.03)] transition-colors hover:border-[#9A632C]/45 dark:bg-card/90',
        style.card
      )}
    >
      <span className={cn('absolute inset-y-0 left-0 w-[3px]', style.bar)} aria-hidden />

      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold',
            style.badge
          )}
        >
          <span className={cn('h-1.5 w-1.5 rounded-full', style.dot)} />
          <span>{wf.label ?? wf.status ?? '未知'}</span>
        </span>
        {statusNote ? (
          <span data-wf-card-status-note="" className="text-[11px] text-muted-foreground">
            {statusNote}
          </span>
        ) : null}
        <code className="rounded bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
          {item.cardId}
        </code>
        {wf.kind ? (
          <span className="rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {wf.kind}
          </span>
        ) : null}
        {wf.project ? (
          <span className="rounded bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-foreground/80">
            {wf.project}
          </span>
        ) : null}
        {item.noSession ? (
          <span className="rounded border border-dashed border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
            无会话
          </span>
        ) : null}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            title="发给主脑（也可直接拖到左上角「主脑」或对话区）"
            aria-label={`发给主脑 ${item.cardId}`}
            onClick={handleSendToMainBrain}
          >
            <Brain className="h-3 w-3" />
            <span className="hidden sm:inline">主脑</span>
          </button>
          <button
            type="button"
            className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            aria-expanded={expanded}
            onClick={(event) => {
              event.stopPropagation();
              setExpanded((prev) => !prev);
            }}
          >
            <span>详情</span>
            {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
          {item.primarySessionId && onOpenSession ? (
            <button
              type="button"
              className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-medium text-foreground/80 transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
              aria-label={`进入会话 ${item.cardId}`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenSession({ sessionId: item.primarySessionId! });
              }}
            >
              <span>会话</span>
              <ExternalLink className="h-3 w-3" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="line-clamp-2 text-[13px] font-medium leading-snug text-foreground">
        {title}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        {wf.harness ? (
          <span className={cn('rounded px-1.5 py-px text-[10px] font-semibold', harnessBadgeStyle)}>
            {wf.harness}
          </span>
        ) : null}
        {wf.model ? <span className="truncate max-w-[160px]">{wf.model}</span> : null}
        {typeof wf.rounds === 'number' && wf.rounds > 0 ? <span>第 {wf.rounds} 轮</span> : null}
        {typeof wf.parts === 'number' && wf.parts > 1 ? <span>{wf.parts} 块并行</span> : null}
        {wf.owner ? <span className="truncate">· {wf.owner}</span> : null}
      </div>

      {wf.blocker ? (
        <div className="truncate rounded-md bg-[#9E3530]/10 px-2 py-1 text-[11px] font-medium text-[#9E3530] dark:bg-[#E8847E]/15 dark:text-[#E8847E]">
          阻断：{wf.blocker}
        </div>
      ) : wf.unverified && wf.unverifiedWhy ? (
        <div className="truncate rounded-md bg-[#9A632C]/10 px-2 py-1 text-[11px] font-medium text-[#9A632C] dark:bg-[#E0A96D]/15 dark:text-[#E0A96D]">
          没验全：{wf.unverifiedWhy}
        </div>
      ) : null}

      {expanded ? (
        <div
          className="mt-1 flex flex-col gap-1.5 border-t border-border/60 pt-2 text-[11px] text-muted-foreground"
          onClick={(event) => event.stopPropagation()}
        >
          {wf.goal && wf.goal !== title ? (
            <div className="whitespace-pre-wrap text-foreground/85">目标：{wf.goal}</div>
          ) : null}
          {wf.owner ? <div>负责 PM Bot：{wf.owner}</div> : null}
          {wf.verdictCard ? (
            <div className="flex items-center gap-1.5">
              <span>对应验收卡：</span>
              {verdictSessionId && onOpenSession ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-foreground hover:bg-foreground/[0.1]"
                  onClick={() => onOpenSession({ sessionId: verdictSessionId })}
                >
                  <span>{wf.verdictCard}</span>
                  <ExternalLink className="h-3 w-3" />
                </button>
              ) : (
                <code className="rounded bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {wf.verdictCard}
                </code>
              )}
            </div>
          ) : null}
          {Array.isArray(wf.partNames) && wf.partNames.length > 0 ? (
            <div>分块：{wf.partNames.join('、')}</div>
          ) : null}
          {item.relatedSessions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              <span>关联会话：</span>
              {item.relatedSessions.map((rel) => {
                const relTone = TONE_STYLE[rel.tone];
                return (
                  <button
                    key={rel.sessionId}
                    type="button"
                    disabled={!onOpenSession}
                    onClick={() => onOpenSession?.({ sessionId: rel.sessionId })}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-md border border-border/70 px-1.5 py-0.5 text-[10px] font-medium transition-colors hover:border-foreground/40',
                      relTone.badge
                    )}
                  >
                    <span>{roleLabel(rel.role)}</span>
                    {rel.label ? <span>· {rel.label}</span> : null}
                    {rel.isArchived ? <span className="opacity-70">(归档)</span> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

const sessionsByWfCardAtom = atom((get) => {
  const grouped = new Map<string, SessionMeta[]>();
  for (const session of Object.values(get(sessionMetaCacheAtom))) {
    const id = session.wf?.card;
    if (typeof id !== 'string') continue;
    const key = id.trim().toLowerCase();
    const group = grouped.get(key);
    if (group) group.push(session);
    else grouped.set(key, [session]);
  }
  return grouped;
});

const selectSessionsForWfCards = (cardIds: readonly string[]) =>
  selectAtom(
    sessionsByWfCardAtom,
    (groups) => cardIds.flatMap((id) => groups.get(id.trim().toLowerCase()) ?? []),
    (previous, next) =>
      previous.length === next.length && previous.every((session, index) => session === next[index])
  );

const mainBrainMentionTargetAtom = atom((get) => get(resolvedMainBrainSessionAtom)?.id ?? null);

const AssistantWfCardMentionsInner = ({
  cardIds,
  onOpenSession,
  className,
}: {
  cardIds: readonly string[];
  onOpenSession?: (target: SessionNavigationTarget) => void;
  className?: string;
}) => {
  const machineMetaCache = useAtomValue(machineMetaCacheAtom);
  const mainBrainSessionId = useAtomValue(mainBrainMentionTargetAtom);

  const sessionsAtom = useMemo(() => selectSessionsForWfCards(cardIds), [cardIds]);
  const sessions = useAtomValue(sessionsAtom);
  const boardCards = useMemo(
    () => collectMachineBoardCards(machineMetaCache as Record<string, unknown>),
    [machineMetaCache]
  );
  const knownCards = useMemo(() => {
    const cards = [...boardCards];
    for (const session of allSessions) {
      if (session.wf?.card) cards.push(session.wf);
    }
    return cards;
  }, [allSessions, boardCards]);
  const mentions = useMemo(
    () =>
      resolveMentionedWfCards({
        cardIds,
        sessions,
        boardCards,
      }),
    [sessions, boardCards, cardIds]
  );
  const verdictIds = useMemo(
    () =>
      mentions
        .map((item) => item.wf.verdictCard?.trim())
        .filter((id): id is string => Boolean(id)),
    [mentions]
  );
  const verdictSessionsAtom = useMemo(() => selectSessionsForWfCards(verdictIds), [verdictIds]);
  const verdictSessions = useAtomValue(verdictSessionsAtom);
  const verdictSessionMap = useMemo(() => {
    if (verdictIds.length === 0) return new Map<string, SessionId>();
    const resolvedVerdicts = resolveMentionedWfCards({
      cardIds: verdictIds,
      sessions: verdictSessions,
      boardCards,
    });
    const map = new Map<string, SessionId>();
    for (const verdict of resolvedVerdicts) {
      if (verdict.primarySessionId) {
        map.set(verdict.cardId.toLowerCase(), verdict.primarySessionId);
      }
    }
    return map;
  }, [boardCards, verdictIds, verdictSessions]);

  if (mentions.length === 0) {
    return null;
  }

  return (
    <div
      data-wf-card-mentions=""
      className={cn(
        mentions.length === 1 ? 'max-w-[540px]' : 'grid grid-cols-1 gap-2 sm:grid-cols-2',
        className
      )}
    >
      {mentions.map((item) => {
        const verdictKey = item.wf.verdictCard?.trim().toLowerCase() ?? '';
        return (
          <InlineWfMentionCard
            key={item.cardId}
            item={item}
            knownCards={knownCards}
            verdictSessionId={verdictSessionMap.get(verdictKey) ?? null}
            mainBrainSessionId={mainBrainSessionId}
            onOpenSession={onOpenSession}
          />
        );
      })}
    </div>
  );
};

/**
 * Automatically detects valid `wf` card IDs mentioned in finished assistant
 * messages and renders live, interactive warm-paper status cards below the text.
 * Returns `null` immediately without atom subscriptions when no card IDs match.
 */
export function AssistantWfCardMentions({
  text,
  onOpenSession,
  className,
}: {
  text: string;
  onOpenSession?: (target: SessionNavigationTarget) => void;
  className?: string;
}) {
  const cardIds = useMemo(() => extractWfCardIdsFromText(text), [text]);
  if (cardIds.length === 0) {
    return null;
  }
  return (
    <AssistantWfCardMentionsInner
      cardIds={cardIds}
      onOpenSession={onOpenSession}
      className={className}
    />
  );
}
