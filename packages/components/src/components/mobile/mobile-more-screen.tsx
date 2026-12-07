import { useRef, useState, type ReactNode } from 'react';
import { Ellipsis, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useLongPress } from '@/hooks/use-long-press';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContentWithoutClose,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/ui/dialog';

export type MobileMoreEntry = {
  id: string;
  title: string;
  description: string;
  icon: ReactNode;
  onOpen: () => void;
};

export function MobileMoreScreen({
  entries,
  pendingId,
  pinnedId,
  onPin,
}: {
  entries: MobileMoreEntry[];
  pendingId?: string;
  pinnedId: string | null;
  onPin: (id: string | null) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      {entries.map((entry) => (
        <MobileMoreCard
          key={entry.id}
          entry={entry}
          pending={entry.id === pendingId}
          isPinned={pinnedId === entry.id}
          onPin={onPin}
        />
      ))}
    </div>
  );
}

function MobileMoreCard({
  entry,
  pending,
  isPinned,
  onPin,
}: {
  entry: MobileMoreEntry;
  pending: boolean;
  isPinned: boolean;
  onPin: (id: string | null) => void;
}) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const contextPress = useRef(false);
  const { handlers, shouldSwallowClick } = useLongPress({
    onLongPress: () => setMenuOpen(true),
  });

  return (
    <div
      data-mobile-more-entry={entry.id}
      className="mobile-glass-card mobile-more-card relative min-w-0 rounded-[28px] border"
    >
      <button
        type="button"
        aria-label={entry.title}
        aria-busy={pending || undefined}
        {...handlers}
        onPointerDown={(event) => {
          contextPress.current = false;
          handlers.onPointerDown?.(event);
        }}
        onClick={(event) => {
          if (event.detail > 0 && (contextPress.current || shouldSwallowClick())) {
            event.preventDefault();
            return;
          }
          entry.onOpen();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          contextPress.current = true;
          setMenuOpen(true);
        }}
        aria-haspopup="dialog"
        className="flex min-h-36 w-full touch-pan-y select-none flex-col items-start gap-2 rounded-[28px] p-4 text-left [-webkit-touch-callout:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="w-full break-words pr-8 text-[17px] font-semibold">{entry.title}</span>
        <span className="w-full break-words pr-2 text-[13px] leading-5 text-muted-foreground">
          {entry.description}
        </span>
        <span className="mt-auto flex items-center gap-1.5 pt-3 text-sm text-muted-foreground">
          <span
            aria-hidden="true"
            data-mobile-more-art={entry.id}
            className="mobile-more-art flex size-9 items-center justify-center"
          >
            {pending ? <Loader2 className="animate-spin" /> : entry.icon}
          </span>
        </span>
      </button>
      <Dialog open={menuOpen} onOpenChange={setMenuOpen}>
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('common.more')}
            className="absolute right-1 top-1 size-11 rounded-full"
          >
            <Ellipsis aria-hidden="true" />
          </Button>
        </DialogTrigger>
        <DialogContentWithoutClose noAnimation className="mobile-glass-card rounded-3xl">
          <DialogTitle>{entry.title}</DialogTitle>
          <DialogDescription>{entry.description}</DialogDescription>
          <Button
            type="button"
            onClick={() => {
              onPin(isPinned ? null : entry.id);
              setMenuOpen(false);
            }}
          >
            {isPinned
              ? t('mobile.more.unpin', 'Remove from tab bar')
              : t('mobile.more.pin', 'Pin to tab bar')}
          </Button>
          <Button type="button" variant="ghost" onClick={() => setMenuOpen(false)}>
            {t('common.cancel')}
          </Button>
        </DialogContentWithoutClose>
      </Dialog>
    </div>
  );
}
