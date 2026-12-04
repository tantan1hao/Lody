import { useEffect, useMemo, useRef, useState } from 'react';
import type { LocalProjectHistoryProvider, SessionId, SessionMeta } from '@lody/shared';
import { getIpcServices } from '@/lib/electron-ipc-client';
import {
  emptyNativeLiveCursor,
  nativeLiveStripVisible,
  nativeSessionKindFor,
  sessionDocumentWriteAction,
  visibleNativeLiveEntries,
  type NativeLiveEntry,
} from './wf-native-session-live';

type LiveIpcResult = {
  ok?: boolean;
  missing?: boolean;
  reset?: boolean;
  offset?: number;
  added?: NativeLiveEntry[];
  entries?: NativeLiveEntry[];
  cardStatus?: string | null;
  error?: string;
};

export function useWfNativeSessionLive(input: {
  session: SessionMeta;
  workspaceId: string | null;
  historyText: string;
  enabled: boolean;
}): NativeLiveEntry[] {
  const kind = nativeSessionKindFor(input.session);
  const sessionId =
    input.session.acpSessionId ?? input.session.externalHistory?.sourceAcpSessionId ?? '';
  const card = input.session.wf?.card ?? '';
  const [entries, setEntries] = useState<NativeLiveEntry[]>([]);
  const [diskCardStatus, setDiskCardStatus] = useState<string | null>(null);
  const writeAttempted = useRef(false);
  const sessionRef = useRef(input.session);
  const workspaceRef = useRef(input.workspaceId);
  sessionRef.current = input.session;
  workspaceRef.current = input.workspaceId;

  useEffect(() => {
    writeAttempted.current = false;
    setEntries([]);
    setDiskCardStatus(null);
  }, [input.session.id, kind, sessionId, card]);

  useEffect(() => {
    if (!input.enabled || !kind || !sessionId) return;
    const ipc = typeof window !== 'undefined' ? window.ipc : undefined;
    if (!ipc?.invoke) return;
    let cancelled = false;
    let cursor = emptyNativeLiveCursor();
    const loop = async () => {
      while (!cancelled) {
        let result: LiveIpcResult;
        try {
          result = (await ipc.invoke('sessionControl.readNativeSessionLive', {
            kind,
            sessionId,
            card,
            offset: cursor.offset,
            waitMs: 8000,
          })) as LiveIpcResult;
        } catch {
          await sleep(1000);
          continue;
        }
        if (cancelled || !result?.ok) {
          await sleep(1000);
          continue;
        }
        const offset = typeof result.offset === 'number' ? result.offset : cursor.offset;
        if (result.reset) {
          const next = Array.isArray(result.entries) ? result.entries : [];
          cursor = { offset, entries: next };
          setEntries(next);
        } else if (Array.isArray(result.added) && result.added.length > 0) {
          const added = result.added;
          cursor = { offset, entries: cursor.entries.concat(added) };
          setEntries(cursor.entries);
        } else {
          cursor = { ...cursor, offset };
        }
        const diskStatus = typeof result.cardStatus === 'string' ? result.cardStatus : null;
        if (diskStatus) setDiskCardStatus(diskStatus);
        const action = sessionDocumentWriteAction({
          cardStatus: diskStatus ?? sessionRef.current.wf?.status ?? null,
          alreadyWritten: writeAttempted.current,
        });
        if (action === 'write-once') {
          const wrote = await writeFinishedSessionDocument({
            session: sessionRef.current,
            workspaceId: workspaceRef.current,
            acpSessionId: sessionId,
          });
          if (wrote) writeAttempted.current = true;
        }
        if (result.missing) await sleep(2000);
      }
    };
    void loop();
    return () => {
      cancelled = true;
    };
  }, [card, input.enabled, kind, sessionId]);

  const cardStatus = diskCardStatus ?? input.session.wf?.status ?? null;
  return useMemo(
    () =>
      nativeLiveStripVisible({ cardStatus, historyText: input.historyText })
        ? visibleNativeLiveEntries(entries, input.historyText)
        : [],
    [cardStatus, entries, input.historyText]
  );
}

async function writeFinishedSessionDocument(input: {
  session: SessionMeta;
  workspaceId: string | null;
  acpSessionId: string;
}): Promise<boolean> {
  const services = getIpcServices();
  const project = input.session.project;
  if (!services || !input.workspaceId || project?.kind !== 'local' || !project.localProjectId) {
    return false;
  }
  const provider: LocalProjectHistoryProvider = input.session.externalHistory?.provider ?? {
    cliType: input.session.cliType,
    agentType: input.session.agentType,
  };
  try {
    const imported = await services.localProjects.importHistory(
      provider,
      input.workspaceId,
      project.localProjectId,
      [input.acpSessionId]
    );
    const summary = importSummary(imported);
    if (!summary || summary.failed > 0) return false;
    if (summary.conflicted > 0) {
      const resolved = await services.localProjects.resolveHistoryConflict(
        provider,
        input.workspaceId,
        project.localProjectId,
        input.session.id as SessionId,
        input.acpSessionId
      );
      if (isHistoryError(resolved)) return false;
    }
    return true;
  } catch {
    // A held history lock is temporary. Leave the write unmarked so the next poll retries.
    return false;
  }
}

function importSummary(value: unknown): { conflicted: number; failed: number } | null {
  if (!value || typeof value !== 'object' || isHistoryError(value) || !('summary' in value)) return null;
  const summary = value.summary;
  if (!summary || typeof summary !== 'object' || !('conflicted' in summary)) return null;
  if (typeof summary.conflicted !== 'number') return null;
  const failed = 'failed' in summary && typeof summary.failed === 'number' ? summary.failed : 0;
  return { conflicted: summary.conflicted, failed };
}

function isHistoryError(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && 'error' in value && value.error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
