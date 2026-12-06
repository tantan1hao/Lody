import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SearchHighlightedText, useSessionSearchBlock } from '../sessions/session-search-context';
import type { InjectedContextKind } from './injected-context';

export function InjectedContextRow({
  kind,
  text,
  searchBlockId,
}: {
  kind: InjectedContextKind;
  text: string;
  searchBlockId?: string;
}) {
  const { t } = useTranslation();
  const searchMatch = useSessionSearchBlock(searchBlockId ?? '');
  const [expanded, setExpanded] = useState(false);
  const open = expanded || Boolean(searchMatch?.activeResultId);
  const labels = {
    'project-rules': t('sessions.injectedContext.projectRules', 'Project rules loaded (AGENTS.md)'),
    environment: t('sessions.injectedContext.environment', 'Environment information loaded'),
    skills: t('sessions.injectedContext.skills', 'Skill instructions loaded'),
  };
  return (
    <details className="w-full min-w-0 text-muted-foreground" open={open}>
      <summary
        className="w-fit max-w-full cursor-pointer rounded py-2 text-xs hover:text-foreground"
        onClick={(event) => {
          event.preventDefault();
          setExpanded((value) => !value);
        }}
      >
        {labels[kind]}
      </summary>
      {open && (
        <pre
          className="mt-1 whitespace-pre-wrap rounded bg-muted/40 p-3 text-xs text-foreground [overflow-wrap:anywhere]"
          data-search-block-id={searchBlockId}
        >
          {searchBlockId ? <SearchHighlightedText blockId={searchBlockId} text={text} /> : text}
        </pre>
      )}
    </details>
  );
}
