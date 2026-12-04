import { useEffect, useState } from 'react';
import type {
  FilePreviewV3Digest,
  FilePreviewV3Request,
  FilePreviewV3Response,
  SessionId,
} from '@lody/shared';
import { decodeFilePreviewText } from '@/lib/code-collab-session-file-provider';

export type RequestBackgroundTaskOutputFile = (
  request: Omit<FilePreviewV3Request, 'v'>
) => Promise<FilePreviewV3Response>;

export function useBackgroundTaskOutput(
  sessionId: SessionId,
  path: string | undefined,
  running: boolean,
  request: RequestBackgroundTaskOutputFile | undefined
) {
  const [snapshot, setSnapshot] = useState<{ path: string; text?: string; error?: string }>();

  useEffect(() => {
    if (!path || !request) return;
    let active = true;
    let reading = false;
    let digest: FilePreviewV3Digest | undefined;

    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await request({ sessionId, path, knownDigest: digest });
        if (!active || result.status === 'unchanged') return;
        if (result.status === 'error') {
          digest = undefined;
          setSnapshot({ path, error: result.message });
        } else if (result.kind === 'text') {
          const text = await decodeFilePreviewText(result);
          if (!active) return;
          digest = result.digest;
          setSnapshot({ path, text });
        } else {
          digest = undefined;
          setSnapshot({ path, error: 'binary' });
        }
      } catch {
        if (active) setSnapshot({ path, error: 'unavailable' });
        digest = undefined;
      } finally {
        reading = false;
      }
    };

    void read();
    const timer = running ? window.setInterval(() => void read(), 2000) : undefined;
    return () => {
      active = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [path, request, running, sessionId]);

  return request && path && snapshot?.path === path ? snapshot : undefined;
}
