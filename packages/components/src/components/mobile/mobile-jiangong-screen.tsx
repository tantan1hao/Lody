import type { ReactNode } from 'react';

export type MobileJiangongCard = {
  id: string;
  project: string;
  title: string;
  status: string;
  sessionId: string | null;
};

export function MobileJiangongScreen({
  cards,
  projectTabs,
  children,
  onBack,
  onOpen,
}: {
  cards: readonly MobileJiangongCard[];
  projectTabs?: ReactNode;
  children?: ReactNode;
  onBack: () => void;
  onOpen: (sessionId: string) => void;
}) {
  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col overflow-x-hidden bg-background text-foreground">
      <header className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border/50 px-2">
        <button
          type="button"
          aria-label="返回"
          onClick={onBack}
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl px-3 text-base"
        >
          返回
        </button>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold">监工</h1>
      </header>
      {projectTabs ? (
        <div className="shrink-0 border-b border-border/50 px-2 py-1">{projectTabs}</div>
      ) : null}
      <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        {cards.length ? <MobileJiangongCardList cards={cards} onOpen={onOpen} /> : null}
        {children}
        {!cards.length && !children ? (
          <p className="px-1 py-8 text-center text-base text-muted-foreground">
            暂无在跑或需处理的任务
          </p>
        ) : null}
      </div>
    </section>
  );
}

export function MobileJiangongCardList({
  cards,
  onOpen,
}: {
  cards: readonly MobileJiangongCard[];
  onOpen: (sessionId: string) => void;
}) {
  return (
    <ul className="flex min-w-0 flex-col gap-3">
      {cards.map((card) => (
        <li key={card.id} className="min-w-0">
          <article className="mobile-glass-card w-full min-w-0 rounded-2xl border">
            <button
              type="button"
              data-session-id={card.sessionId ?? undefined}
              disabled={card.sessionId == null}
              onClick={() => {
                if (card.sessionId) onOpen(card.sessionId);
              }}
              className="flex min-h-11 w-full min-w-0 flex-col items-start justify-center gap-1 break-words px-4 py-3 text-left"
            >
              <span className="text-sm text-muted-foreground">{card.project}</span>
              <span className="w-full break-words text-base font-medium">{card.title}</span>
              <span className="text-sm">{card.status}</span>
            </button>
          </article>
        </li>
      ))}
    </ul>
  );
}
