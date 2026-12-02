import { useState, type ReactNode } from 'react';
import { Ellipsis } from 'lucide-react';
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
  pinnedId,
  onPin,
}: {
  entries: MobileMoreEntry[];
  pinnedId: string | null;
  onPin: (id: string | null) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 p-3">
      {entries.map((entry) => (
        <MobileMoreCard
          key={entry.id}
          entry={entry}
          isPinned={pinnedId === entry.id}
          onPin={onPin}
        />
      ))}
    </div>
  );
}

function MobileMoreCard({
  entry,
  isPinned,
  onPin,
}: {
  entry: MobileMoreEntry;
  isPinned: boolean;
  onPin: (id: string | null) => void;
}) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const { handlers, shouldSwallowClick } = useLongPress({
    onLongPress: () => setMenuOpen(true),
  });

  return (
    <div
      data-mobile-more-entry={entry.id}
      className="mobile-glass-card relative min-w-0 rounded-3xl border"
    >
      <button
        type="button"
        aria-label={entry.title}
        {...handlers}
        onClick={(event) => {
          if (shouldSwallowClick()) {
            event.preventDefault();
            return;
          }
          entry.onOpen();
        }}
        onContextMenu={(event) => event.preventDefault()}
        className="flex min-h-40 w-full touch-pan-y select-none flex-col items-start gap-2 rounded-3xl p-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden="true"
          className="flex size-11 items-center justify-center rounded-2xl bg-primary/10 text-primary"
        >
          {entry.icon}
        </span>
        <span className="w-full break-words pr-8 font-semibold">{entry.title}</span>
        <span className="break-words text-sm text-muted-foreground">{entry.description}</span>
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
