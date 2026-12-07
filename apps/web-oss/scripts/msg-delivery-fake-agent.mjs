// Synthetic ACP agent for msg-delivery-check.mjs. It records every prompt and
// steer it receives into a JSONL receipt log (the check's primary evidence)
// together with whether the previous prompt was still outstanding, and lets
// the check script drive its behavior through markers in the message text:
//   WFHOLD <tag>    hold this turn in an unfinished tool step until release-<tag>
//   WFSTEER <tag>   a steer; hold its acknowledgment until release-<tag>
//   WFCATCHUP <tag> stream five numbered segments, then end the turn
// Anything else gets a plain immediate reply. Steer capability is declared per
// channel: `request` (a separate _lody/session/steer request, Codex style) or
// `prompt` (a session/prompt carrying a steer marker in _meta, Claude style,
// declared exactly like the real Claude extension does).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

const [channel, logPath, controlDir] = process.argv.slice(2);
if (channel !== 'request' && channel !== 'prompt') {
  throw new Error('usage: msg-delivery-fake-agent.mjs <request|prompt> <log.jsonl> <control-dir>');
}
if (!logPath || !controlDir) {
  throw new Error('usage: msg-delivery-fake-agent.mjs <request|prompt> <log.jsonl> <control-dir>');
}
mkdirSync(dirname(logPath), { recursive: true });
mkdirSync(controlDir, { recursive: true });

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => send({ id, result });
const notifySessionUpdate = (sessionId, update) =>
  send({ method: 'session/update', params: { sessionId, update } });
const textChunk = (sessionId, text) =>
  notifySessionUpdate(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  });

const record = (entry) =>
  appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), channel, pid: process.pid, ...entry }) + '\n');
const promptText = (params) =>
  (params?.prompt ?? []).filter((item) => item?.type === 'text').map((item) => item.text).join('\n');
const markerOf = (text, prefix) => {
  const match = new RegExp(`(?:^|\\s)${prefix}\\s+(\\S+)`).exec(text ?? '');
  return match ? match[1] : null;
};
const steerIdOf = (params) =>
  params?._meta?.lody?.steer?.id ?? params?._meta?.claudeCode?.steer?.id ?? null;

const sessions = new Map();
const adoptSession = (sessionId) => {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, { outstanding: new Map() });
  }
  return sessions.get(sessionId);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForRelease = async (tag) => {
  await waitFor(() => existsSync(join(controlDir, `release-${tag}`)));
};
const waitFor = async (predicate) => {
  const deadline = Date.now() + 2 * 60 * 1000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(100);
  }
  throw new Error('Synthetic ACP control timed out');
};
const replyPrompt = (sessionId, session, id, response) => {
  const text = session.outstanding.get(id);
  // Record before writing the reply. A snapshot taken before a crash can
  // prove no prompt response had been sent at the moment the CLI was killed.
  record({ event: 'session/prompt_response', sessionId, id, requestText: text, ...response });
  session.outstanding.delete(id);
  send({ id, ...response });
};

const finishTurn = (sessionId, session, id, text) => {
  textChunk(sessionId, `Completed ${text}`);
  replyPrompt(sessionId, session, id, { result: { stopReason: 'end_turn' } });
};

const handlePrompt = async (id, params) => {
  const sessionId = params.sessionId;
  const session = adoptSession(sessionId);
  const text = promptText(params);
  const steerId = steerIdOf(params);
  record({
    event: 'session/prompt',
    sessionId,
    id,
    text,
    prevPending: session.outstanding.size > 0,
    steerId,
    ...(process.env.WF_GATE_ATTACHMENT_PROOF === '1' ? {
      images: params.prompt.filter((block) => block.type === 'image').map((block) => block.data),
      resources: params.prompt.filter((block) => block.type === 'resource_link').map((block) => block.uri),
    } : {}),
  });
  session.outstanding.set(id, text);

  if (steerId) {
    const tag = markerOf(text, 'WFSTEER');
    await waitForRelease(tag ?? steerId);
    // Prompt-channel semantics: steer_applied is the mid-turn acknowledgment
    // (the marker reached the agent while the previous prompt is still
    // outstanding). The prompt response only comes when the whole turn ends —
    // answering it first would end the logical prompt and the CLI would
    // reject the steer as stale.
    send({ method: '_lody/session/steer_applied', params: { sessionId, steerId } });
    record({ event: 'steer_applied', sessionId, steerId });
    await waitFor(() => session.outstanding.size <= 1);
    textChunk(sessionId, `Completed ${text}`);
    replyPrompt(sessionId, session, id, { result: { stopReason: 'end_turn' } });
    return;
  }

  const failureTag = markerOf(text, 'WFPOSTFAIL');
  if (failureTag) {
    textChunk(sessionId, `Started ${text}`);
    await waitForRelease(failureTag);
    replyPrompt(sessionId, session, id, { error: { code: -32603, message: 'Fixture failed after receiving the prompt' } });
    return;
  }

  const holdTag = markerOf(text, 'WFHOLD');
  if (holdTag) {
    notifySessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: `hold-${holdTag}`,
      title: `Holding ${holdTag}`,
      kind: 'execute',
      status: 'in_progress',
    });
    if (holdTag === 'turn-gate-a') textChunk(sessionId, `Completed ${text}`);
    await waitForRelease(holdTag);
    notifySessionUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: `hold-${holdTag}`,
      status: 'completed',
    });
    if (holdTag === 'turn-gate-a') {
      session.outstanding.delete(id);
      reply(id, { stopReason: 'end_turn' });
    } else {
      finishTurn(sessionId, session, id, text);
    }
    return;
  }

  const catchupTag = markerOf(text, 'WFCATCHUP');
  if (catchupTag) {
    // Leave the phone time to go offline before the first segment lands.
    await sleep(2500);
    for (let index = 1; index <= 5; index++) {
      // Trailing newline: streamed chunks concatenate into one assistant
      // message, so the separator keeps the five segments readable lines.
      const segment = `WFCATCHUP ${catchupTag} ${index}/5\n`;
      textChunk(sessionId, segment);
      record({ event: 'agent_message_chunk', sessionId, text: segment, index });
      await sleep(650);
    }
    replyPrompt(sessionId, session, id, { result: { stopReason: 'end_turn' } });
    return;
  }

  await sleep(80);
  finishTurn(sessionId, session, id, text);
};

const steeringMeta =
  channel === 'request'
    ? { lody: { steering: { version: 1, transport: 'request', upstreamTurn: 'same', configPolicy: 'active' } } }
    : { lody: { steering: { version: 1, transport: 'prompt', upstreamTurn: 'handoff', configPolicy: 'apply' } } };

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize') {
    void (async () => {
      if (channel === 'request') {
        const startupFaultPath = join(controlDir, 'initialize-fault');
        if (existsSync(startupFaultPath)) {
          const { kind, marker } = JSON.parse(readFileSync(startupFaultPath, 'utf8'));
          if (kind === 'fail') {
            record({ event: 'initialize_failed', marker });
            send({ id, error: { code: -32603, message: 'Fixture rejected ACP initialize' } });
            return;
          }
          if (kind === 'hold') {
            record({ event: 'initialize_blocked', marker });
            await waitForRelease(marker);
          }
        }
      }
      // The check script drops a "slow-init" control file to stretch the
      // executor-accepted -> prompt-written window (cold start) so the honest
      // intermediate bubble state is observable.
      if (existsSync(join(controlDir, 'slow-init'))) {
        record({ event: 'slow_initialize_wait', ms: 1500 });
        await sleep(1500);
      }
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, _meta: steeringMeta },
        agentInfo: { name: `wf-msg-delivery-${channel}`, version: '1.0.0' },
        authMethods: [],
      });
    })();
  } else if (method === 'session/new') {
    const sessionId = randomUUID();
    adoptSession(sessionId);
    record({ event: 'session/new', sessionId });
    reply(id, { sessionId });
  } else if (method === 'session/load') {
    adoptSession(params.sessionId);
    record({ event: 'session/load', sessionId: params.sessionId });
    reply(id, {});
  } else if (method === 'session/prompt') {
    void handlePrompt(id, params);
  } else if (method === '_lody/session/steer') {
    const sessionId = params.sessionId;
    const session = adoptSession(sessionId);
    const text = promptText(params);
    record({ event: '_lody/session/steer', sessionId, text, prevPending: session.outstanding.size > 0, steerId: params.steerId ?? null });
    void (async () => {
      const tag = markerOf(text, 'WFSTEER');
      await waitForRelease(tag ?? params.steerId);
      reply(id, { outcome: 'injected' });
      send({ method: '_lody/session/steer_applied', params: { sessionId, steerId: params.steerId } });
      record({ event: 'steer_applied', sessionId, steerId: params.steerId });
    })();
  } else if (method === 'session/set_mode' || method === 'session/cancel') {
    reply(id, {});
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Unsupported synthetic agent method: ${method}` } });
  }
});
lines.on('close', () => {
  for (const [sessionId, session] of sessions) {
    for (const [id, text] of session.outstanding) {
      record({ event: 'session/prompt_disconnected', sessionId, id, requestText: text });
    }
  }
  process.exit(0);
});
