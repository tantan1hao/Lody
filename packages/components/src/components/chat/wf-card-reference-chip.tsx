'use client';

import { X } from 'lucide-react';
import type { WfCardDragPayload } from '@/lib/wf-card-drag';
import { describeWfCardStatusNote } from '@/lib/wf-card-mentions';
import { cn } from '@/lib/utils';

interface WfCardReferenceChipProps {
  card: WfCardDragPayload;
  onRemove?: (cardId: string) => void;
  className?: string;
}

function statusDotClass(status?: string): string {
  const s = (status ?? '').trim();
  if (/通过|pass/i.test(s)) {
    return 'bg-emerald-600 dark:bg-emerald-400';
  }
  if (/没过|失败|阻断|fail|error/i.test(s)) {
    return 'bg-[#9E3530] dark:bg-[#E8847E]';
  }
  if (/在跑|验收|排队|待|running|review/i.test(s)) {
    return 'bg-[#9A632C] dark:bg-[#E0A96D]';
  }
  return 'bg-muted-foreground/60';
}

function buildCardTooltip(card: WfCardDragPayload): string {
  const head = [card.cardId, card.project, card.status].filter(Boolean).join(' · ');
  const parts = [head];
  if (card.title?.trim()) parts.push(`标题：${card.title.trim()}`);
  if (card.blocker?.trim()) parts.push(`卡点：${card.blocker.trim()}`);
  if (card.goal?.trim() && card.goal.trim() !== card.title?.trim()) {
    parts.push(`目标：${card.goal.trim()}`);
  }
  return parts.join('\n');
}

export function WfCardReferenceChip({
  card,
  onRemove,
  className,
}: WfCardReferenceChipProps) {
  const preview = (card.blocker || card.title || card.goal || '').replace(/\s+/g, ' ').trim();
  const statusNote = describeWfCardStatusNote({ label: card.status, status: card.status });

  return (
    <div
      data-wf-card-ref={card.cardId}
      title={buildCardTooltip(card)}
      className={cn(
        'group/chip relative flex max-w-72 flex-col gap-0.5 rounded-lg border border-border/75',
        'bg-[#FAF8F4]/95 px-2.5 py-1.5 text-xs shadow-[0_1px_2px_rgba(28,24,18,0.03)] dark:bg-muted/50',
        className
      )}
    >
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <span
          className={cn('h-1.5 w-1.5 shrink-0 rounded-full', statusDotClass(card.status))}
          aria-hidden="true"
        />
        <code className="truncate rounded bg-foreground/[0.06] px-1 py-px font-mono text-[11px] font-medium text-foreground">
          {card.cardId}
        </code>
        {card.project ? (
          <span className="shrink-0 truncate max-w-20 text-[11px] font-medium text-foreground/80">
            {card.project}
          </span>
        ) : null}
        {card.status ? (
          <span className="shrink-0 truncate max-w-16 text-[10px] text-muted-foreground">
            {card.status}
          </span>
        ) : null}
        {statusNote ? (
          <span data-wf-card-status-note="" className="min-w-0 truncate text-[10px] text-muted-foreground">
            {statusNote}
          </span>
        ) : null}
        {onRemove ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(card.cardId);
            }}
            className={cn(
              'ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-xs',
              'text-muted-foreground opacity-65 transition-opacity hover:bg-muted-foreground/20 hover:text-foreground hover:opacity-100'
            )}
            aria-label={`移除任务卡 ${card.cardId}`}
          >
            <X className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      {preview ? (
        <div className="truncate text-[11px] text-foreground/75">{preview}</div>
      ) : null}
    </div>
  );
}
