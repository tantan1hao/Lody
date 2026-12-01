import { useEffect, useMemo, useRef, useState } from 'react';
import type { LocalProjectHistoryProvider, SessionId, SessionMeta } from '@lody/shared';
import { getIpcServices } from '@/lib/electron-ipc-client';
import {
  emptyNativeLiveCursor,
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
  const writeAttempted = useRef(false);
  const sessionRef = useRef(input.session);
  const workspaceRef = useRef(input.workspaceId);
  sessionRef.current = input.session;
  workspaceRef.current = input.workspaceId;

  useEffect(() => {
    writeAttempted.current = false;
    setEntries([]);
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
        const action = sessionDocumentWriteAction({
          cardStatus: diskStatus ?? sessionRef.current.wf?.status ?? null,
          alreadyWritten: writeAttempted.current,
        });
        if (action === 'write-once') {
          writeAttempted.current = true;
          await writeFinishedSessionDocument({
            session: sessionRef.current,
            workspaceId: workspaceRef.current,
            acpSessionId: sessionId,
          });
        }
        if (result.missing) await sleep(2000);
      }
    };
    void loop();
    return () => {
      cancelled = true;
    };
  }, [card, input.enabled, kind, sessionId]);

  return useMemo(
    () => visibleNativeLiveEntries(entries, input.historyText),
    [entries, input.historyText]
  );
}

async function writeFinishedSessionDocument(input: {
  session: SessionMeta;
  workspaceId: string | null;
  acpSessionId: string;
}): Promise<void> {
  const services = getIpcServices();
  const project = input.session.project;
  if (!services || !input.workspaceId || project?.kind !== 'local' || !project.localProjectId) {
    return;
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
    if (!imported || typeof imported !== 'object' || !('summary' in imported)) return;
    if (imported.summary.conflicted > 0) {
      await services.localProjects.resolveHistoryConflict(
        provider,
        input.workspaceId,
        project.localProjectId,
        input.session.id as SessionId,
        input.acpSessionId
      );
    }
  } catch {
    // The live tail already shows the native file. One write attempt is enough.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
