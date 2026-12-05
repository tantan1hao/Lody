import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { RoomSyncRecovery } from '@/lib/room-sync-state';

export function SessionSyncRecovery({ recovery }: { recovery: RoomSyncRecovery | null }) {
  const { t } = useTranslation();
  const [copiedReport, setCopiedReport] = useState('');
  if (!recovery) return null;

  const { error, outcome } = recovery;
  const summary =
    outcome === 'recovered'
      ? t('sessions.syncRecovery.recovered', 'Automatically recovered (reason: {{code}})', error)
      : t('sessions.syncRecovery.failed', 'Sync failed ({{code}})', error);
  const report = [summary, error.message, error.occurredAt].join('\n');

  return (
    <details className="rounded-md border border-border px-3 py-2 text-xs">
      <summary className="cursor-pointer break-words">{summary}</summary>
      <p className="mt-2 break-words whitespace-pre-wrap">{error.message}</p>
      <time className="block text-muted-foreground" dateTime={error.occurredAt}>
        {new Date(error.occurredAt).toLocaleString()}
      </time>
      <button
        className="mt-2 underline"
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(report);
            setCopiedReport(report);
          } catch {
            toast.error(t('sessions.syncRecovery.copyFailed', 'Could not copy diagnostics'));
          }
        }}
      >
        {copiedReport === report
          ? t('sessions.syncRecovery.copied', 'Diagnostics copied')
          : t('sessions.syncRecovery.copy', 'Copy diagnostics')}
      </button>
    </details>
  );
}
