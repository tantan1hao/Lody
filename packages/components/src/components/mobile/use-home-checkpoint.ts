import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Flock } from '@loro-dev/flock-wasm';
import { LoroRepo } from 'loro-repo';
import { usePlatform } from '@lody/platform/react';
import {
  createLoroStreamUrl,
  getLoroMetaStreamId,
  isMachineDocRoomId,
  LORO_STREAMS_BUCKET_ID,
  streamsSnapshotCodec,
} from '@lody/shared';
import { userAtom } from '@/atoms';
import { requestCheckpoint } from '@/lib/home-checkpoint-request';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';

async function readCheckpoint(url: string, userId: string, signal: AbortSignal) {
  const startup = await globalThis.__lodyStartupCheckpoint;
  const raw = startup?.streamUrl === url ? startup.bytes : await requestCheckpoint(url, signal);
  if (!raw || signal.aborted) return [];
  const bytes = await streamsSnapshotCodec.decompress(new Uint8Array(raw));
  if (signal.aborted) return [];
  // This replica is only a view of the last server checkpoint. It has no
  // transport or persistent storage, and cannot advance the live repo's cursor.
  const snapshot = await LoroRepo.create({
    storageAdapter: {
      async loadMeta() {
        return Flock.strictFromFile(bytes);
      },
      async loadDoc() {
        return undefined;
      },
      async save() {},
    },
  });
  try {
    const docs = await snapshot.listDoc();
    return docs.flatMap(({ docId, deleted, meta }) =>
      !deleted &&
      isMachineDocRoomId(docId) &&
      meta.ownerUserId === userId &&
      typeof meta.id === 'string'
        ? [{ ...meta, id: meta.id }]
        : []
    );
  } finally {
    await snapshot.destroy();
  }
}

export function useHomeCheckpoint(needed: boolean) {
  const { workspaceId, enabled } = useResolvedWorkspaceScope();
  const { selfHostedStreams } = usePlatform().sync;
  const userId = useAtomValue(userAtom)?.id;
  const url = useMemo(() => {
    if (
      !enabled ||
      !workspaceId ||
      !selfHostedStreams ||
      selfHostedStreams.baseUrl !== window.location.origin
    )
      return null;
    return createLoroStreamUrl({
      baseUrl: selfHostedStreams.baseUrl,
      bucketId: LORO_STREAMS_BUCKET_ID,
      streamId: getLoroMetaStreamId(workspaceId),
    });
  }, [enabled, selfHostedStreams, workspaceId]);
  const [snapshot, setSnapshot] = useState<{
    url: string;
    userId: string;
    machines: Awaited<ReturnType<typeof readCheckpoint>>;
  }>();
  useEffect(() => {
    if (!needed || !url || !userId) return;
    const abort = new AbortController();
    void readCheckpoint(url, userId, abort.signal)
      .then((machines) => {
        if (!abort.signal.aborted) setSnapshot({ url, userId, machines });
      })
      .catch(() => {});
    return () => abort.abort();
  }, [needed, url, userId]);
  return needed && snapshot?.url === url && snapshot.userId === userId
    ? snapshot.machines
    : undefined;
}
