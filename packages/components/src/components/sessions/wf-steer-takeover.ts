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
  /** Only called once the stop+resume command actually left the client. */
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

export type WfTakeoverChannel = {
  steer: (card: string, text: string) => Promise<WfSteerReply>;
  /** Issues the stop+resume redirect; resolves true only once it is on the wire. */
  redirect: (card: string, text: string) => Promise<boolean>;
  notify: (level: 'success' | 'warning' | 'error', message: string) => void;
};

/**
 * The whole chat-entry send route for a wf-managed session, kept free of React
 * so it can be driven directly: steer first, then stop+resume, then report.
 */
export async function sendWfSessionMessage(
  channel: WfTakeoverChannel,
  request: WfTakeoverRequest & { hasNonText: boolean }
): Promise<boolean> {
  const { card, text, running, hasNonText } = request;
  if (!text.trim()) {
    channel.notify('error', '这是 wf 的会话，只能把文字交给 wf；图片和文件请发给项目经理');
    return false;
  }
  if (hasNonText) {
    channel.notify('warning', '图片和文件没转过去：wf 续跑只收文字');
  }
  const outcome = await takeoverWfSession(
    {
      steer: channel.steer,
      fallback: channel.redirect,
      onFallback: (message) => channel.notify('warning', message),
    },
    { card, text, running }
  );
  if (outcome.kind === 'steered') {
    channel.notify('success', '已插进在跑的会话');
    return true;
  }
  if (outcome.kind === 'empty') {
    channel.notify('error', '这是 wf 的会话，只能把文字交给 wf；图片和文件请发给项目经理');
    return false;
  }
  return outcome.sent;
}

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
  }
  const sent = await deps.fallback(card, text);
  if (sent) {
    deps.onFallback?.(WF_STEER_FALLBACK_NOTICE);
  }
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
