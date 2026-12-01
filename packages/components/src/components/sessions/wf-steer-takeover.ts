export type WfSteerReply = {
  ok: boolean;
  /** wf exits 3 when the session cannot be steered; null means the call never ran. */
  exitCode: number | null;
  error?: string;
};

export type WfTakeoverDeps = {
  steer: (card: string, text: string) => Promise<WfSteerReply>;
  /** The previous behaviour: stop the card, then resume it with this text. */
  fallback: (card: string, text: string) => Promise<boolean>;
  onFallback?: (message: string) => void;
};

export type WfTakeoverRequest = {
  card: string;
  text: string;
  /** Whether the card is currently running; only a running session can be steered. */
  running: boolean;
};

export type WfTakeoverOutcome =
  | { kind: 'empty' }
  | { kind: 'steered' }
  /** `sent` reports whether the stop+resume command actually left the client. */
  | { kind: 'fallback'; sent: boolean };

export const WF_STEER_FALLBACK_NOTICE = '没能插话，已停下续跑';

/**
 * Hand a message to a wf card: try to steer it into the running session first,
 * and only stop + resume when that is not possible.
 */
export async function takeoverWfSession(
  deps: WfTakeoverDeps,
  request: WfTakeoverRequest
): Promise<WfTakeoverOutcome> {
  const { card, text, running } = request;
  if (!text.trim()) {
    return { kind: 'empty' };
  }
  if (running) {
    const reply = await deps.steer(card, text);
    if (reply.ok) {
      return { kind: 'steered' };
    }
    deps.onFallback?.(WF_STEER_FALLBACK_NOTICE);
  }
  const sent = await deps.fallback(card, text);
  return { kind: 'fallback', sent };
}

type IpcBridge = { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> };

/** Steer through the Electron main process, which owns the local `wf` binary. */
export async function steerViaElectronIpc(card: string, text: string): Promise<WfSteerReply> {
  const ipc = typeof window !== 'undefined' ? (window as { ipc?: IpcBridge }).ipc : undefined;
  if (!ipc?.invoke) {
    return { ok: false, exitCode: null, error: 'steer unavailable outside the desktop app' };
  }
  try {
    const reply = (await ipc.invoke('sessionControl.wfSteer', { card, text })) as
      | WfSteerReply
      | undefined;
    if (!reply || typeof reply.ok !== 'boolean') {
      return { ok: false, exitCode: null, error: 'steer returned no result' };
    }
    return reply;
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
