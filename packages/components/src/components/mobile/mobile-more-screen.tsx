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
    <div className="grid grid-cols-2 gap-3">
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
      className="mobile-glass-card mobile-more-card relative min-w-0 rounded-[28px] border"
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
        className="flex min-h-36 w-full touch-pan-y select-none flex-col items-start gap-2 rounded-[28px] p-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="w-full break-words pr-8 text-[17px] font-semibold text-[#1c1c1e]">
          {entry.title}
        </span>
        <span className="w-full break-words pr-2 text-[13px] leading-5 text-muted-foreground">
          {entry.description}
        </span>
        <span className="mt-auto flex items-center gap-1.5 pt-3 text-sm text-muted-foreground">
          <span
            aria-hidden="true"
            data-mobile-more-art={entry.id}
            className="mobile-more-art flex size-9 items-center justify-center"
          >
            {entry.icon}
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
