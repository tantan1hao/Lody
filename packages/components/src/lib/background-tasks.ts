import {
  parseClaudeBackgroundTaskExitCode,
  parseClaudeBackgroundTaskResult,
  parseClaudeCommandLaunch,
  parseClaudeTaskNotifications,
  type ClaudeTaskNotificationRecord,
  SubagentTaskPayloadSchema,
  type SubagentTaskPayload,
} from '@lody/shared';

/** Derive panel rows from synced history without mutating the session. */
export type BackgroundTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'ended'
  | 'unknown';
export type BackgroundTaskKind = 'shell' | 'subagent' | 'monitor' | 'scheduled';

export type BackgroundTask = {
  /** `taskId` for lifecycle tasks, `toolCallId` otherwise. */
  id: string;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  /** Provider status before normalization (e.g. `killed`). */
  rawStatus?: string;
  stopReason?: 'requested' | 'time_limit' | 'session_restart' | 'reported';
  name: string;
  command?: string;
  terminalOutput?: string;
  outputFile?: string;
  nativeTaskId?: string;
  agentId?: string;
  prompt?: string;
  description?: string;
  isQuickQuery?: boolean;
  actor?: string;
  summary?: string;
  error?: string;
  /** Claude background commands report their exit code only in the completion notice. */
  exitCode?: number;
  modelId?: string;
  startedAtMs?: number;
  startIsTurnTime?: boolean;
  endedAtMs?: number;
  endIsTurnTime?: boolean;
  usage?: SubagentTaskPayload['usage'];
  lastToolName?: string;
  /** History entry that spawned the task — the "jump back" target. */
  historyId: string;
  toolCallId?: string;
  /** Child session this task runs in, when Claude ACP task metadata names one. */
  sessionId?: string;
  source: 'lifecycle' | 'tool_call';
};

/** Structural history entry: the web's mirror type differs from the hand-written union. */
export interface BackgroundTaskHistoryEntry {
  id: string;
  role?: string;
  timestamp?: string;
  startedAt?: number;
  endedAt?: number;
  finished?: boolean;
  items?: readonly unknown[];
}

const SUBAGENT_TOOL_NAMES = new Set(['task', 'agent', 'spawn_agent', 'subagent']);

type ToolCallRef = {
  toolCallId: string;
  status?: string;
  title?: string;
  toolName?: string;
  command?: string;
  terminalOutput?: string;
  /** Per-item time from replayed notifications; falls back to the entry time. */
  startedAtMs?: number;
  /** Text blocks persisted on the tool call, in order. The launch description (Bash) or
   * prompt (Agent) is the first; later blocks are the launch notice. */
  contentText: readonly string[];
  rawInput: Record<string, unknown>;
  rawOutput?: Record<string, unknown>;
  declaredOutput?: ReturnType<typeof parseClaudeBackgroundTaskResult>;
  commandLaunch?: ReturnType<typeof parseClaudeCommandLaunch>;
  monitorId?: string;
  meta?: Record<string, unknown>;
  entry: BackgroundTaskHistoryEntry;
};

const CHILD_SESSION_KEYS = [
  'sessionId',
  'childSessionId',
  'session_id',
  'child_session_id',
] as const;

/** Read a child-session id from a Claude ACP task payload or its `_meta.lody.task` mirror. */
export function readChildSessionId(value: unknown): string | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  for (const key of CHILD_SESSION_KEYS) {
    const found = asString(record[key]);
    if (found) return found;
  }
  const task = asRecord(asRecord(asRecord(record._meta)?.lody)?.task);
  if (!task) return undefined;
  for (const key of CHILD_SESSION_KEYS) {
    const found = asString(task[key]);
    if (found) return found;
  }
  return undefined;
}

function readToolChildSessionId(tool: ToolCallRef): string | undefined {
  return (
    readChildSessionId(tool.rawInput) ??
    readChildSessionId({ _meta: tool.meta }) ??
    readChildSessionId(tool.rawOutput)
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function entryStartMs(entry: BackgroundTaskHistoryEntry): number | undefined {
  const started = finite(entry.startedAt);
  if (started !== undefined) return started;
  if (entry.timestamp) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isTurnLive(entry: BackgroundTaskHistoryEntry): boolean {
  return entry.finished !== true && finite(entry.endedAt) === undefined;
}

function firstLine(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const line = value.trim().split('\n')[0]?.trim();
  if (!line) return undefined;
  return line;
}

type ClaudeTaskNotificationHit = {
  record: ClaudeTaskNotificationRecord;
  atMs: number | undefined;
};

function notificationStatus(status: ClaudeTaskNotificationRecord['status']): BackgroundTaskStatus {
  return status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'stopped';
}

/**
 * The description or prompt the model sent with the launch. Machine-side history
 * strips rawInput, but the launch content block survives: Bash carries the
 * description and Agent the prompt as the first text block.
 */
function firstLaunchTextBlock(tool: ToolCallRef): string | undefined {
  for (const text of tool.contentText) {
    const value = text.trim();
    if (!value) continue;
    if (
      parseClaudeBackgroundTaskResult(value) ||
      parseClaudeCommandLaunch(value) ||
      value.startsWith('Async agent launched successfully.')
    ) {
      continue;
    }
    return value;
  }
  return undefined;
}

function toolNameOf(ref: Pick<ToolCallRef, 'toolName' | 'title'>): string | undefined {
  return (ref.toolName ?? ref.title)?.trim().toLowerCase();
}

function isReadOnlyShellQuery(command: string): boolean {
  // Only recognize simple invocations and known flags. Complex shell syntax and
  // unfamiliar options stay visible, even when the first command looks read-only.
  if (!/^[^\r\n]+$/.test(command)) return false;
  const parts = command.trim().match(/'[^']*'|[^\t ]+/g) ?? [];
  if (parts.join(' ') !== command.trim().replace(/[\t ]+/g, ' ')) return false;
  const [program, ...args] = parts;
  const isSimpleArg = (arg: string) => /^(?:[\w./:@%+=,][\w./:@%+=,-]*|'[^'-][^']*')$/.test(arg);
  switch (program) {
    case 'git': {
      const [subcommand, ...options] = args;
      return (
        subcommand === 'status' &&
        options.every((arg) => /^(?:-s|--short|--porcelain|-b)$/.test(arg))
      );
    }
    case 'ls':
      return args.every((arg) => isSimpleArg(arg) || /^-[aAlhtrS1d]+$/.test(arg));
    case 'rg':
    case 'grep':
      return args.every((arg) => isSimpleArg(arg) || /^-[niflcswFHIRE]+$/.test(arg));
    case 'pwd':
    case 'cat':
    case 'head':
    case 'tail':
    case 'stat':
    case 'wc':
      return args.every((arg) => isSimpleArg(arg) || /^-[nclwLm]+$/.test(arg));
    default:
      return false;
  }
}

export function isBackgroundShellToolCall(rawInput: Record<string, unknown>): boolean {
  const flag = rawInput.run_in_background ?? rawInput.runInBackground;
  return (flag === true || flag === 'true') && asString(rawInput.command) !== undefined;
}

export function isSubagentDispatchToolCall(
  ref: Pick<ToolCallRef, 'toolName' | 'title' | 'rawInput'>
): boolean {
  const name = toolNameOf(ref);
  if (name && SUBAGENT_TOOL_NAMES.has(name)) return true;
  return (
    asString(ref.rawInput.subagent_type) !== undefined &&
    asString(ref.rawInput.prompt) !== undefined
  );
}

export function normalizeLifecycleStatus(
  status: SubagentTaskPayload['status']
): BackgroundTaskStatus {
  switch (status) {
    case 'pending':
    case 'in_progress':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
  }
  return 'unknown';
}

/** Status for a background-starting tool call that has no lifecycle record. */
export function deriveToolCallStatus(
  kind: Exclude<BackgroundTaskKind, 'scheduled'>,
  toolStatus: string | undefined,
  turnLive: boolean
): BackgroundTaskStatus {
  if (toolStatus === 'failed') return 'failed';
  // A subagent dispatch call stays in progress until the subagent returns.
  if (kind === 'subagent' && toolStatus === 'completed') return 'completed';
  return turnLive ? 'running' : 'unknown';
}

function parseLifecycleItem(item: Record<string, unknown>): SubagentTaskPayload | null {
  const { type: _type, ...rest } = item;
  const parsed = SubagentTaskPayloadSchema.safeParse(rest);
  if (!parsed.success) return null;
  const { output_file, ...task } = parsed.data;
  const outputFile = asString(task.outputFile) ?? asString(output_file);
  return { ...task, ...(outputFile ? { outputFile } : {}) };
}

type Lifecycle = {
  task: SubagentTaskPayload;
  entry: BackgroundTaskHistoryEntry;
  sessionId?: string;
};

function readTaskStopId(tool: ToolCallRef): string | undefined {
  if (toolNameOf(tool) !== 'taskstop' || tool.status !== 'completed') return undefined;
  const structuredId = asString(tool.rawOutput?.task_id);
  if (structuredId) return structuredId;
  for (const text of [tool.terminalOutput, ...tool.contentText]) {
    if (!text) continue;
    try {
      const id = asString(asRecord(JSON.parse(text))?.task_id);
      if (id) return id;
    } catch {
      // Old TaskStop results can contain plain text.
    }
  }
  return undefined;
}

function classifyBackgroundTask({
  lifecycle,
  tool,
  notification,
  stopped,
  confirmedStopAt,
}: {
  lifecycle?: Lifecycle;
  tool?: ToolCallRef;
  notification?: ClaudeTaskNotificationHit;
  stopped?: boolean;
  confirmedStopAt?: number;
}): BackgroundTask | undefined {
  const task = lifecycle?.task;
  const id = task?.taskId ?? tool?.toolCallId;
  const anchor = tool?.entry ?? lifecycle?.entry;
  if (!id || !anchor || task?.skipTranscript) return undefined;

  const toolName = tool && toolNameOf(tool);
  const command = tool?.command;
  const launch = tool?.commandLaunch;
  const declared = tool?.declaredOutput;
  const monitorId = tool?.monitorId;
  const scheduled = task?.taskKind === 'scheduled';
  const kind: BackgroundTaskKind | undefined = scheduled
    ? 'scheduled'
    : toolName === 'monitor'
      ? 'monitor'
      : task?.taskType === 'local_bash' ||
          task?.actor === 'local_bash' ||
          toolName === 'bash' ||
          command !== undefined
        ? 'shell'
        : task || (tool && isSubagentDispatchToolCall(tool))
          ? 'subagent'
          : undefined;
  if (!kind) return undefined;

  const nativeId = launch?.taskId ?? monitorId ?? declared?.taskId;
  const matchedLaunch =
    nativeId !== undefined && (!task || nativeId === id || declared?.agentId === id);
  const rawOutputFile =
    !task || matchedLaunch ? (declared?.outputFile ?? launch?.outputFile) : undefined;
  const record = notification?.record;
  const outputFile = task?.outputFile ?? rawOutputFile ?? record?.outputFile;
  const backgroundFlag = !!tool && isBackgroundShellToolCall(tool.rawInput);
  const terminalResult = tool?.terminalOutput !== undefined;
  const unfinishedCall = tool?.status === 'pending' || tool?.status === 'in_progress';
  const interruptedCall = unfinishedCall && !terminalResult && !isTurnLive(anchor);
  if (kind === 'monitor' && !matchedLaunch && !outputFile) return undefined;
  if (kind === 'shell') {
    if (toolName === 'bash' && terminalResult && !matchedLaunch && !outputFile && !backgroundFlag)
      return undefined;
    if (!task && !matchedLaunch && !backgroundFlag && !record) return undefined;
  }

  const summary = task?.summary ?? record?.summary;
  const rawStatus = task?.rawStatus ?? (!task ? (record?.status ?? tool?.status) : undefined);
  const restart = /^Background agent "(.+)" didn't finish before the previous session ended$/.exec(
    summary ?? ''
  );
  const timeLimit =
    /^Background command ".+" was stopped after reaching its background time limit$/.test(
      summary ?? ''
    );
  const monitorExit = /^Monitor ".+" script failed \(exit (\d+)\)$/.exec(summary ?? '')?.[1];
  const exitCode =
    monitorExit === undefined
      ? (parseClaudeBackgroundTaskExitCode(summary) ??
        parseClaudeBackgroundTaskExitCode(record?.summary))
      : Number(monitorExit);
  const raw = rawStatus?.trim().toLowerCase();
  const rawStopped =
    raw === 'stopped' || raw === 'killed' || raw === 'cancelled' || raw === 'canceled';
  const rawFailed = raw === 'failed' || raw === 'error';
  const sameAsDescription = !!summary && summary === task?.description && !task?.error;
  const legacyClaude = matchedLaunch || task?.actor === 'Claude task' || kind === 'monitor';
  let status = task
    ? normalizeLifecycleStatus(task.status)
    : record
      ? notificationStatus(record.status)
      : matchedLaunch && tool?.status !== 'failed'
        ? 'running'
        : deriveToolCallStatus(
            kind === 'subagent' ? 'subagent' : 'shell',
            tool?.status,
            isTurnLive(anchor)
          );
  let stopReason: BackgroundTask['stopReason'];
  if (status === 'running' && interruptedCall && !matchedLaunch && !outputFile) status = 'unknown';
  if (confirmedStopAt !== undefined && (status === 'running' || status === 'unknown')) {
    status = 'stopped';
    stopReason = 'requested';
  } else if (status === 'completed' && kind === 'monitor') {
    status = 'ended';
  } else if (status === 'failed' || status === 'stopped') {
    if (rawStopped) stopReason = 'reported';
    else if (!rawStatus && restart) stopReason = 'session_restart';
    else if (!rawStatus && timeLimit) stopReason = 'time_limit';
    else if (
      !rawStatus &&
      !task?.error &&
      exitCode === undefined &&
      (stopped || (sameAsDescription && kind !== 'monitor'))
    ) {
      stopReason = 'requested';
    }

    if (stopReason) status = 'stopped';
    else if (kind === 'monitor' && !rawStatus && exitCode === undefined && !task?.error)
      status = 'ended';
    else if (legacyClaude && !rawFailed && exitCode === undefined && !task?.error)
      status = 'unknown';
  }

  const startedAt =
    task?.startedAtEpochSeconds === undefined
      ? tool?.startedAtMs
      : task.startedAtEpochSeconds * 1000;
  const startedAtMs = startedAt ?? entryStartMs(anchor);
  const turnEnd =
    !task && tool && kind === 'subagent' && status === 'completed'
      ? finite(tool.entry.endedAt)
      : undefined;
  const explicitEnd =
    task?.endedAtEpochSeconds === undefined ? notification?.atMs : task.endedAtEpochSeconds * 1000;
  const confirmedEnd = status === 'stopped' ? confirmedStopAt : undefined;
  const inferredEnd =
    status !== 'running' && startedAtMs !== undefined && task?.usage?.durationMs !== undefined
      ? startedAtMs + task.usage.durationMs
      : undefined;
  const endedAtMs = explicitEnd ?? confirmedEnd ?? turnEnd ?? inferredEnd;

  const description =
    asString(task?.description) ??
    asString(tool?.rawOutput?.description) ??
    asString(tool?.rawInput.description) ??
    restart?.[1] ??
    (tool && kind === 'shell' ? firstLaunchTextBlock(tool) : undefined) ??
    (kind === 'subagent' && declared && tool?.title !== tool?.toolName ? tool?.title : undefined);
  const prompt =
    asString(tool?.rawInput.prompt) ??
    (kind === 'subagent' ? ((tool && firstLaunchTextBlock(tool)) ?? task?.description) : undefined);
  const actor =
    task?.actor ??
    task?.subagentType ??
    task?.workflowName ??
    asString(tool?.rawInput.subagent_type);
  const duration =
    task?.usage?.durationMs ??
    (startedAt !== undefined && endedAtMs !== undefined ? endedAtMs - startedAt : undefined);
  const isQuickQuery =
    kind === 'shell' &&
    status === 'completed' &&
    duration !== undefined &&
    duration >= 0 &&
    duration < 30_000 &&
    command !== undefined &&
    (task?.taskType === 'local_bash' || toolName === 'bash') &&
    isReadOnlyShellQuery(command);
  return {
    id,
    kind,
    status,
    rawStatus,
    stopReason,
    name: firstLine(description) ?? firstLine(command) ?? firstLine(prompt) ?? actor ?? id,
    command,
    terminalOutput:
      matchedLaunch && (launch?.source === 'notice' || declared || monitorId)
        ? undefined
        : tool?.terminalOutput,
    outputFile,
    nativeTaskId: matchedLaunch
      ? nativeId
      : outputFile
        ? parseClaudeBackgroundTaskResult(task)?.taskId
        : undefined,
    agentId: matchedLaunch ? declared?.agentId : undefined,
    prompt,
    description,
    isQuickQuery,
    actor,
    summary,
    error:
      status === 'failed' && kind === 'subagent' && summary !== description
        ? (task?.error ?? summary)
        : status === 'failed' || status === 'stopped'
          ? task?.error
          : undefined,
    exitCode,
    modelId: task?.modelId,
    startedAtMs,
    startIsTurnTime: startedAt === undefined,
    endedAtMs,
    endIsTurnTime:
      explicitEnd === undefined &&
      confirmedEnd === undefined &&
      (turnEnd !== undefined || (startedAt === undefined && inferredEnd !== undefined)),
    usage: task?.usage,
    lastToolName: task?.lastToolName,
    historyId: anchor.id,
    toolCallId: tool?.toolCallId ?? task?.toolUseId,
    sessionId: lifecycle?.sessionId ?? (tool && readToolChildSessionId(tool)),
    source: task ? 'lifecycle' : 'tool_call',
  };
}

export function collectBackgroundTasks(
  history: readonly BackgroundTaskHistoryEntry[],
  getConfirmedStopAt?: (taskId: string) => number | undefined
): BackgroundTask[] {
  const toolCalls = new Map<string, ToolCallRef>();
  const lifecycle = new Map<string, Lifecycle>();
  const notificationsByTaskId = new Map<string, ClaudeTaskNotificationHit>();
  const notificationsByToolUseId = new Map<string, ClaudeTaskNotificationHit>();

  for (const entry of history) {
    if (!entry || !Array.isArray(entry.items)) continue;
    const entryStart = entryStartMs(entry);
    for (const raw of entry.items) {
      const item = asRecord(raw);
      if (!item) continue;
      if (item.type === 'text') {
        // Claude reports background task outcomes as <task-notification> user text.
        // Machine-side replay materializes them as lifecycle items, but sessions
        // persisted before that only carry the text, so the panel parses both.
        const text = asString(item.text);
        if (!text || !text.includes('<task-notification>')) continue;
        for (const record of parseClaudeTaskNotifications(text)) {
          notificationsByTaskId.set(record.taskId, { record, atMs: entryStart });
          if (record.toolUseId) {
            notificationsByToolUseId.set(record.toolUseId, { record, atMs: entryStart });
          }
        }
      } else if (item.type === 'tool_call') {
        const toolCallId = asString(item.toolCallId);
        if (!toolCallId) continue;
        const content: readonly unknown[] = Array.isArray(item.content) ? item.content : [];
        const terminalBlocks = content.flatMap((value) => {
          const block = asRecord(value);
          return block?.type === 'terminal_output' && typeof block.output === 'string'
            ? [block.output]
            : [];
        });
        const terminalOutput = terminalBlocks.length ? terminalBlocks.join('\n') : undefined;
        const rawInput = asRecord(item.rawInput) ?? {};
        const ref = { toolName: asString(item.toolName), title: asString(item.title), rawInput };
        const name = toolNameOf(ref);
        const declaredOutput =
          item.status !== 'failed' &&
          (name === 'bash' || name === 'agent' || name === 'task' || name === 'monitor')
            ? parseClaudeBackgroundTaskResult([item.rawOutput, item.content])
            : undefined;
        const terminalCommand = content
          .map(asRecord)
          .find((block) => block?.type === 'terminal_command');
        toolCalls.set(toolCallId, {
          ...ref,
          command: asString(rawInput.command) ?? asString(terminalCommand?.command),
          toolCallId,
          status: asString(item.status),
          terminalOutput,
          startedAtMs: finite(item.startedAt),
          contentText: content.flatMap((value: unknown) => {
            const block = asRecord(value);
            const inner = asRecord(block?.type === 'content' ? block.content : undefined);
            return block?.type === 'content' && inner?.type === 'text'
              ? [asString(inner.text) ?? '']
              : [];
          }),
          rawOutput: asRecord(item.rawOutput),
          declaredOutput,
          commandLaunch:
            name === 'bash' || name === 'monitor'
              ? parseClaudeCommandLaunch([item.rawOutput, item.content])
              : undefined,
          monitorId:
            name === 'monitor'
              ? /^Monitor started \(task ([\w-]+),/.exec(terminalOutput ?? '')?.[1]
              : undefined,
          meta: asRecord(item._meta),
          entry,
        });
      } else if (item.type === 'subagent_task') {
        const task = parseLifecycleItem(item);
        if (!task) continue;
        const prev = lifecycle.get(task.taskId);
        const sessionId = readChildSessionId(item) ?? prev?.sessionId;
        lifecycle.set(task.taskId, {
          task: prev ? { ...prev.task, ...task } : task,
          entry: prev?.entry ?? entry,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
      }
    }
  }

  const tasks: BackgroundTask[] = [];
  const linkedToolCallIds = new Set<string>();
  const launches = new Map<string, ToolCallRef>();
  const stoppedIds = new Set<string>();
  for (const tool of toolCalls.values()) {
    const nativeId = tool.commandLaunch?.taskId ?? tool.monitorId ?? tool.declaredOutput?.taskId;
    for (const id of [nativeId, tool.declaredOutput?.agentId]) {
      if (id && !launches.has(id)) launches.set(id, tool);
    }
    const stopId = readTaskStopId(tool);
    if (stopId) stoppedIds.add(stopId);
  }

  for (const life of lifecycle.values()) {
    const { task } = life;
    const linked = task.toolUseId ? toolCalls.get(task.toolUseId) : undefined;
    const tool = launches.get(task.taskId) ?? linked;
    if (task.toolUseId) linkedToolCallIds.add(task.toolUseId);
    if (tool) linkedToolCallIds.add(tool.toolCallId);
    const row = classifyBackgroundTask({
      lifecycle: life,
      tool,
      notification:
        notificationsByTaskId.get(task.taskId) ??
        (task.toolUseId ? notificationsByToolUseId.get(task.toolUseId) : undefined),
      stopped: stoppedIds.has(task.taskId),
      confirmedStopAt: getConfirmedStopAt?.(task.taskId),
    });
    if (row) tasks.push(row);
  }

  for (const tool of toolCalls.values()) {
    if (linkedToolCallIds.has(tool.toolCallId)) continue;
    const nativeId = tool.commandLaunch?.taskId ?? tool.monitorId ?? tool.declaredOutput?.taskId;
    if ([nativeId, tool.declaredOutput?.agentId].some((id) => id && lifecycle.has(id))) continue;
    const row = classifyBackgroundTask({
      tool,
      notification:
        (nativeId ? notificationsByTaskId.get(nativeId) : undefined) ??
        notificationsByToolUseId.get(tool.toolCallId),
      stopped: nativeId !== undefined && stoppedIds.has(nativeId),
      confirmedStopAt: getConfirmedStopAt?.(tool.toolCallId),
    });
    if (row) tasks.push(row);
  }

  return sortBackgroundTasks(tasks);
}

/** Running first; inside each group the most recent activity first. */
export function sortBackgroundTasks(tasks: readonly BackgroundTask[]): BackgroundTask[] {
  const rank = (task: BackgroundTask) => (task.status === 'running' ? 0 : 1);
  const recency = (task: BackgroundTask) => task.endedAtMs ?? task.startedAtMs ?? 0;
  return tasks
    .map((task, index) => ({ task, index }))
    .sort(
      (a, b) =>
        rank(a.task) - rank(b.task) ||
        (rank(a.task) === 0
          ? (b.task.startedAtMs ?? 0) - (a.task.startedAtMs ?? 0)
          : recency(b.task) - recency(a.task)) ||
        a.index - b.index
    )
    .map(({ task }) => task);
}

/** Elapsed time; a running task keeps counting against `nowMs`. */
export function backgroundTaskDurationMs(
  task: Pick<
    BackgroundTask,
    'status' | 'startedAtMs' | 'endedAtMs' | 'usage' | 'startIsTurnTime' | 'endIsTurnTime'
  >,
  nowMs: number
): number | undefined {
  if (task.startIsTurnTime || task.endIsTurnTime) return undefined;
  if (task.startedAtMs !== undefined && task.endedAtMs !== undefined) {
    return Math.max(0, task.endedAtMs - task.startedAtMs);
  }
  if (task.usage?.durationMs !== undefined) return task.usage.durationMs;
  if (task.status === 'running' && task.startedAtMs !== undefined) {
    return Math.max(0, nowMs - task.startedAtMs);
  }
  return undefined;
}

export function formatBackgroundTaskDuration(ms: number | undefined): string {
  if (ms === undefined) return '—';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** Window event the side panel fires to scroll the conversation to a history entry. */
export const SCROLL_TO_HISTORY_EVENT = 'lody:session-scroll-to-history';
export type ScrollToHistoryDetail = { sessionId: string; historyId: string };

export function requestScrollToHistory(detail: ScrollToHistoryDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ScrollToHistoryDetail>(SCROLL_TO_HISTORY_EVENT, { detail }));
}
