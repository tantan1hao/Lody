import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  type DragEndEvent,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { useTranslation } from 'react-i18next';
import type { MessageQueueItem, SessionHistory, SessionId } from '@lody/shared';
import { queueText } from '@/i18n/message-queue';
import { isSteerDeliveryExpired, STEER_DELIVERY_TIMEOUT_MS } from './queued-message-steer';
import { TooltipProvider } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import {
  NO_SCROLL_EDGE_OVERFLOW,
  buildScrollEdgeFadeMask,
  readScrollEdgeOverflow,
  scrollEdgeOverflowEquals,
} from '@/lib/scroll-edge-fade';
import { MessageQueueRow } from './message-queue-row';
import { useMessageQueueEditing } from './use-message-queue-editing';

export type MessageQueueDisplayProps = {
  sessionId: SessionId;
  items: MessageQueueItem[];
  steering?: {
    history: readonly Pick<
      SessionHistory,
      'id' | 'role' | 'status' | 'timestamp' | 'inputConfig'
    >[];
    onQueue: (id: string) => void | Promise<void>;
    onCancel: (id: string) => void | Promise<void>;
  };
  onRemove: (cid: string) => void | Promise<void>;
  onReorder: (activeCid: string, overCid: string) => void | Promise<void>;
  onEditStart: (item: MessageQueueItem) => void | Promise<void>;
  onEditCancel: (item: MessageQueueItem) => void | Promise<void>;
  onEditSave: (item: MessageQueueItem, task: string) => void | Promise<void>;
  onSteer: (item: MessageQueueItem) => void | Promise<void>;
  showSteerAction?: boolean;
  nativeSteer?: boolean;
  className?: string;
};

const FADE_PX = 20;

export function MessageQueueDisplay({
  sessionId,
  items,
  steering,
  onRemove,
  onReorder,
  onEditStart,
  onEditCancel,
  onEditSave,
  onSteer,
  showSteerAction = false,
  nativeSteer = false,
  className,
}: MessageQueueDisplayProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(NO_SCROLL_EDGE_OVERFLOW);

  const editing = useMessageQueueEditing(items, { onEditStart, onEditCancel, onEditSave });

  const itemIds = useMemo(() => items.map((item) => item.$cid), [items]);
  const canReorder = items.length > 1;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const updateOverflow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const next = readScrollEdgeOverflow(el);
    setOverflow((current) => (scrollEdgeOverflowEquals(current, next) ? current : next));
  }, []);

  useLayoutEffect(() => {
    updateOverflow();
  }, [editing.editingCid, items, updateOverflow]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const handler = () => updateOverflow();
    el.addEventListener('scroll', handler, { passive: true });
    const cleanupResizeObserver = observeResizeOnAnimationFrame(el, handler);
    return () => {
      el.removeEventListener('scroll', handler);
      cleanupResizeObserver();
    };
  }, [updateOverflow]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const overId = event.over?.id;
      if (!overId) return;
      const activeCid = String(event.active.id);
      const overCid = String(overId);
      if (activeCid === overCid) return;
      void onReorder(activeCid, overCid);
    },
    [onReorder]
  );

  const steerNotices = steering?.history
    .filter((entry) => entry.role === 'user' && entry.status === 'pending_apply')
    .map((entry) => <PendingSteerNotice key={entry.id} entry={entry} actions={steering} />);

  if (items.length === 0) return steerNotices?.length ? <>{steerNotices}</> : null;

  const fadeMask = buildScrollEdgeFadeMask(overflow, FADE_PX);

  // Single rounded shell with header row; rows below use divide-y to feel like one continuous list
  // rather than a stack of independent cards. Bottom corners stay square so it visually attaches
  // to the chat composer below.
  return (
    <>
      {steerNotices}
      <TooltipProvider>
        <div
          className={cn(
            'overflow-hidden rounded-md rounded-b-none border border-b-0 border-border/50',
            'bg-muted/40',
            className
          )}
        >
          <div className="flex items-center justify-between px-2.5 py-1 text-[11px] text-muted-foreground">
            <span className="font-medium">
              {t('sessions.messageQueue.upNext', 'Up next')}
              <span className="ml-1.5 text-muted-foreground/60">
                {t('sessions.messageQueue.queuedCount', {
                  count: items.length,
                  defaultValue: '{{count}} queued',
                })}
              </span>
            </span>
          </div>

          <div
            ref={scrollRef}
            className="divide-y divide-border/30 overflow-y-auto border-t border-border/30"
            style={{
              maxHeight: 'min(25vh, 240px)',
              maskImage: fadeMask,
              WebkitMaskImage: fadeMask,
            }}
          >
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
            >
              <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
                {items.map((item, index) => {
                  const isEditing = editing.editingCid === item.$cid;
                  return (
                    <MessageQueueRow
                      key={item.$cid}
                      sessionId={sessionId}
                      item={item}
                      index={index}
                      showSteerAction={showSteerAction && (nativeSteer || index === 0)}
                      nativeSteer={nativeSteer}
                      canReorder={canReorder}
                      isEditing={isEditing}
                      editValue={isEditing ? editing.editValue : ''}
                      isPending={editing.pendingCid === item.$cid}
                      onEditValueChange={editing.setEditValue}
                      onStartEdit={(nextItem) => {
                        void editing.startEdit(nextItem);
                      }}
                      onCancelEdit={(nextItem) => {
                        void editing.cancelEdit(nextItem);
                      }}
                      onSaveEdit={(nextItem) => {
                        void editing.saveEdit(nextItem);
                      }}
                      onRemove={onRemove}
                      onSteer={onSteer}
                    />
                  );
                })}
              </SortableContext>
            </DndContext>
          </div>
        </div>
      </TooltipProvider>
    </>
  );
}

function PendingSteerNotice({
  entry,
  actions,
}: {
  entry: NonNullable<MessageQueueDisplayProps['steering']>['history'][number];
  actions: NonNullable<MessageQueueDisplayProps['steering']>;
}) {
  const { t } = useTranslation();
  const [expired, setExpired] = useState(() => isSteerDeliveryExpired(entry.timestamp));
  const [acting, setActing] = useState(false);
  useEffect(() => {
    const remaining = Date.parse(entry.timestamp) + STEER_DELIVERY_TIMEOUT_MS - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      setExpired(true);
      return;
    }
    const timer = setTimeout(() => setExpired(true), remaining);
    return () => clearTimeout(timer);
  }, [entry.timestamp]);

  async function resolve(action: (id: string) => void | Promise<void>) {
    setActing(true);
    try {
      await action(entry.id);
    } finally {
      setActing(false);
    }
  }

  return (
    <div className="mb-1 rounded-md border border-border/50 bg-muted/40 px-2.5 py-1.5 text-xs">
      <div role="status" className={expired ? 'text-destructive' : 'text-muted-foreground'}>
        {t(expired ? queueText.steerTimedOut : queueText.steerDelivering)}
      </div>
      <div className="truncate">
        {entry.inputConfig?.prompt || t('sessions.messageQueue.imageOnly', '[Image message]')}
      </div>
      {expired && (
        <div className="mt-1 flex gap-3">
          <button
            type="button"
            className="underline"
            disabled={acting}
            onClick={() => void resolve(actions.onQueue)}
          >
            {t(queueText.steerQueueInstead)}
          </button>
          <button
            type="button"
            className="underline"
            disabled={acting}
            onClick={() => void resolve(actions.onCancel)}
          >
            {t('common.cancel', 'Cancel')}
          </button>
        </div>
      )}
    </div>
  );
}
