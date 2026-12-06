type StartupCheckpoint = {
  streamUrl: string;
  bytes: ArrayBuffer | null;
};

declare global {
  var __lodyStartupCheckpoint: Promise<StartupCheckpoint | null> | undefined;
}

export async function requestCheckpoint(streamUrl: string, signal: AbortSignal) {
  const options: RequestInit = {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
  };
  const head = await fetch(streamUrl, { ...options, method: 'HEAD' });
  const offset = head.headers.get('Stream-Snapshot-Offset');
  if (!head.ok || !offset || offset === '-1') return null;
  const response = await fetch(`${streamUrl}/snapshot/${encodeURIComponent(offset)}`, options);
  return response.ok ? response.arrayBuffer() : null;
}

export function preloadHomeCheckpoint(signal: AbortSignal): void {
  globalThis.__lodyStartupCheckpoint = (async () => {
    const response = await fetch('/.well-known/lody-oss.json', {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
    if (!response.ok) return null;
    const config: unknown = await response.json();
    if (
      !config ||
      typeof config !== 'object' ||
      !('controlOrigin' in config) ||
      config.controlOrigin !== location.origin ||
      !('workspace' in config) ||
      !config.workspace ||
      typeof config.workspace !== 'object' ||
      !('id' in config.workspace) ||
      typeof config.workspace.id !== 'string'
    )
      return null;
    const streamUrl = `${location.origin}/ds/lody/${encodeURIComponent(config.workspace.id + ':meta')}`;
    return { streamUrl, bytes: await requestCheckpoint(streamUrl, signal) };
  })().catch(() => null);
}
