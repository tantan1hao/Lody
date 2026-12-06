import { InjectedContextRow } from '../ai-gui/injected-context-row';
import { DEFAULT_CONVERSATION_FONT_SIZE } from '../../atoms/settings';
import { UserPlainTextBlock } from '../ai-gui/view';
import { isWfCardPrompt, type NativeLiveEntry } from './wf-native-session-live';

export function WfNativeSessionLiveList({ entries }: { entries: readonly NativeLiveEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div
      data-wf-native-session-live="true"
      className="max-h-64 shrink-0 overflow-auto border-t border-border bg-background px-4 py-2"
    >
      {entries.map((entry) => (
        <article
          key={entry.id}
          data-native-live-id={entry.id}
          data-native-live-role={entry.role}
          className="py-1 text-sm text-foreground"
        >
          {entry.toolName ? (
            <div data-native-live-tool={entry.toolName} className="font-medium">
              {entry.toolName}
            </div>
          ) : null}
          {entry.injectedContext ? (
            <InjectedContextRow kind={entry.injectedContext} text={entry.text} />
          ) : isWfCardPrompt(entry) ? (
            <UserPlainTextBlock text={entry.text} fontSize={DEFAULT_CONVERSATION_FONT_SIZE} />
          ) : (
            <pre className="whitespace-pre-wrap font-sans">{entry.text}</pre>
          )}
        </article>
      ))}
    </div>
  );
}
