import {
  parseClaudeBackgroundTaskExitCode,
  parseClaudeBackgroundTaskResult,
  parseClaudeTaskNotifications,
  type ClaudeTaskNotificationRecord,
  SubagentTaskPayloadSchema,
  type SubagentTaskPayload,
} from '@lody/shared';

/**
 * Derive the "后台任务 / Background tasks" side panel rows purely from the session history
 * that is already synced to this client. Nothing is persisted.
 *
 * Sources, in priority order:
 *  1. `subagent_task` items — the provider-neutral lifecycle record (Claude Task/background
 *     Bash via `_meta.lody.task`, Codex collab agents, Kimi). Merged by `taskId` across
 *     entries; their status is authoritative.
 *  2. `tool_call` items that start background work but have no lifecycle record (older
 *     history, agents that don't publish one):
 *       - Bash calls that declare a Claude task output, or shell calls with a background flag
 *       - subagent dispatch calls (`Task` / `Agent`, or `subagent_type` + `prompt` input)
 *     Their status is best-effort: a failed tool call is failed, a finished subagent call is
 *     completed, and anything else is "running" while the owning turn is live and "unknown"
 *     after it ended (we cannot see whether the background process exited).
 */

export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';
export type BackgroundTaskKind = 'shell' | 'subagent' | 'scheduled';

export type BackgroundTask = {
  /** `taskId` for lifecycle tasks, `toolCallId` otherwise. */
  id: string;
  kind: BackgroundTaskKind;
  status: BackgroundTaskStatus;
  /** Provider status before normalization (e.g. `killed`). */
  rawStatus?: string;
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
  endedAtMs?: number;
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
const NAME_MAX = 80;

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
  return line.length > NAME_MAX ? `${line.slice(0, NAME_MAX - 1)}…` : line;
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
      value.startsWith('Command running in background with ID:') ||
      value.startsWith('Async agent launched successfully.')
    ) {
      continue;
    }
    return value;
  }
  return undefined;
}

/**
 * Fold parsed <task-notification> records back onto the collected rows. Tool-call
 * rows are the pre-machine-parse representation, so the notification is
 * authoritative there; lifecycle rows keep their status but accept the end time
 * and exit code that older machines did not record.
 */
function applyClaudeTaskNotifications(
  tasks: BackgroundTask[],
  byTaskId: Map<string, ClaudeTaskNotificationHit>,
  byToolUseId: Map<string, ClaudeTaskNotificationHit>
): void {
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    const hit =
      (task.nativeTaskId !== undefined ? byTaskId.get(task.nativeTaskId) : undefined) ??
      (task.toolCallId !== undefined ? byToolUseId.get(task.toolCallId) : undefined) ??
      (task.source === 'lifecycle' ? byTaskId.get(task.id) : undefined);
    if (!hit) continue;
    const { record, atMs } = hit;
    const exitCode = parseClaudeBackgroundTaskExitCode(record.summary);
    if (task.source === 'tool_call') {
      const status = notificationStatus(record.status);
      tasks[index] = {
        ...task,
        status,
        rawStatus: record.status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(record.summary !== undefined ? { summary: record.summary } : {}),
        ...(task.outputFile === undefined && record.outputFile !== undefined
          ? { outputFile: record.outputFile }
          : {}),
        ...(task.endedAtMs === undefined && atMs !== undefined ? { endedAtMs: atMs } : {}),
      };
      continue;
    }
    tasks[index] = {
      ...task,
      ...(task.endedAtMs === undefined && atMs !== undefined ? { endedAtMs: atMs } : {}),
      ...(task.exitCode === undefined && exitCode !== undefined ? { exitCode } : {}),
      ...(task.summary === undefined && record.summary !== undefined
        ? { summary: record.summary }
        : {}),
    };
  }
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

export function collectBackgroundTasks(
  history: readonly BackgroundTaskHistoryEntry[]
): BackgroundTask[] {
  const toolCalls = new Map<string, ToolCallRef>();
  const lifecycle = new Map<
    string,
    { task: SubagentTaskPayload; entry: BackgroundTaskHistoryEntry; sessionId?: string }
  >();
  const notificationsByTaskId = new Map<
    string,
    { record: ClaudeTaskNotificationRecord; startedAtMs: number | undefined }
  >();
  const notificationsByToolUseId = new Map<
    string,
    { record: ClaudeTaskNotificationRecord; startedAtMs: number | undefined }
  >();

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
        const terminalOutput = content.length
          ? content
              .flatMap((value: unknown) => {
                const block = asRecord(value);
                return block?.type === 'terminal_output' && typeof block.output === 'string'
                  ? [block.output]
                  : [];
              })
              .join('\n')
          : undefined;
        const rawInput = asRecord(item.rawInput) ?? {};
        const ref = { toolName: asString(item.toolName), title: asString(item.title), rawInput };
        const name = toolNameOf(ref);
        const declaredOutput =
          item.status !== 'failed' && (name === 'bash' || name === 'agent' || name === 'task')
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

  for (const { task, entry, sessionId: lifecycleSessionId } of lifecycle.values()) {
    if (task.toolUseId) linkedToolCallIds.add(task.toolUseId);
    if (task.skipTranscript) continue;
    const tool = task.toolUseId ? toolCalls.get(task.toolUseId) : undefined;
    const sessionId = lifecycleSessionId ?? (tool ? readToolChildSessionId(tool) : undefined);
    const command = tool?.command;
    const prompt = tool ? asString(tool.rawInput.prompt) : undefined;
    const kind: BackgroundTaskKind =
      task.taskKind === 'scheduled'
        ? 'scheduled'
        : task.taskType === 'local_bash' ||
            (tool && toolNameOf(tool) === 'bash') ||
            command !== undefined
          ? 'shell'
          : 'subagent';
    const bashOutputNotice =
      tool && toolNameOf(tool) === 'bash'
        ? tool.terminalOutput?.match(
            /^Command running in background with ID: ([\w-]+)\. Output is being written to: ([^\r\n]+)\.\s*$/
          )
        : undefined;
    const declared =
      kind === 'scheduled'
        ? undefined
        : tool?.declaredOutput?.taskId === task.taskId
          ? tool.declaredOutput
          : parseClaudeBackgroundTaskResult(task);
    const outputFile =
      declared?.outputFile ??
      task.outputFile ??
      (bashOutputNotice?.[1] === task.taskId ? asString(bashOutputNotice[2]) : undefined);
    const status =
      task.status === 'failed' &&
        (task.rawStatus?.toLowerCase() === 'stopped' || task.rawStatus?.toLowerCase() === 'killed')
        ? 'stopped'
        : normalizeLifecycleStatus(task.status);
    const anchor = tool?.entry ?? entry;
    const startedAtMs =
      task.startedAtEpochSeconds !== undefined
        ? task.startedAtEpochSeconds * 1000
        : (tool?.startedAtMs ?? entryStartMs(anchor));
    let endedAtMs =
      task.endedAtEpochSeconds !== undefined ? task.endedAtEpochSeconds * 1000 : undefined;
    if (
      endedAtMs === undefined &&
      status !== 'running' &&
      startedAtMs !== undefined &&
      task.usage?.durationMs !== undefined
    ) {
      endedAtMs = startedAtMs + task.usage.durationMs;
    }
    const actor = task.actor ?? task.subagentType ?? task.workflowName;
    const description = asString(task.description) ?? asString(tool?.rawInput.description);
    const durationMs =
      startedAtMs !== undefined && endedAtMs !== undefined
        ? endedAtMs - startedAtMs
        : task.usage?.durationMs;
    const isQuickQuery =
      kind === 'shell' &&
      status === 'completed' &&
      durationMs !== undefined &&
      durationMs >= 0 &&
      durationMs < 30_000 &&
      (task.taskType === 'local_bash' || (tool && toolNameOf(tool) === 'bash')) &&
      command !== undefined &&
      isReadOnlyShellQuery(command);
    tasks.push({
      id: task.taskId,
      kind,
      status,
      ...(task.rawStatus !== undefined ? { rawStatus: task.rawStatus } : {}),
      name:
        firstLine(description) ?? firstLine(command) ?? firstLine(prompt) ?? actor ?? task.taskId,
      ...(command !== undefined ? { command } : {}),
      terminalOutput: declared ? undefined : tool?.terminalOutput,
      outputFile,
      nativeTaskId: declared?.taskId,
      agentId: declared?.agentId,
      ...(prompt !== undefined
        ? { prompt }
        : kind === 'subagent' && task.description
          ? { prompt: task.description }
          : {}),
      ...(description !== undefined ? { description } : {}),
      ...(isQuickQuery ? { isQuickQuery: true } : {}),
      ...(actor !== undefined ? { actor } : {}),
      ...(task.summary !== undefined ? { summary: task.summary } : {}),
      ...(task.error !== undefined ? { error: task.error } : {}),
      ...(parseClaudeBackgroundTaskExitCode(task.summary) !== undefined
        ? { exitCode: parseClaudeBackgroundTaskExitCode(task.summary) }
        : {}),
      ...(task.modelId !== undefined ? { modelId: task.modelId } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(endedAtMs !== undefined ? { endedAtMs } : {}),
      ...(task.usage !== undefined ? { usage: task.usage } : {}),
      ...(task.lastToolName !== undefined ? { lastToolName: task.lastToolName } : {}),
      historyId: anchor.id,
      ...(task.toolUseId !== undefined ? { toolCallId: task.toolUseId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      source: 'lifecycle',
    });
  }

  for (const tool of toolCalls.values()) {
    if (linkedToolCallIds.has(tool.toolCallId)) continue;
    const declared = tool.declaredOutput;
    const kind =
      (declared && toolNameOf(tool) === 'bash') || isBackgroundShellToolCall(tool.rawInput)
        ? 'shell'
        : isSubagentDispatchToolCall(tool)
          ? 'subagent'
          : null;
    if (!kind) continue;
    const command = tool.command;
    const prompt =
      asString(tool.rawInput.prompt) ??
      (kind === 'subagent' ? firstLaunchTextBlock(tool) : undefined);
    const description =
      asString(asRecord(tool.rawOutput)?.description) ??
      asString(tool.rawInput.description) ??
      (kind === 'shell' ? firstLaunchTextBlock(tool) : undefined) ??
      (kind === 'subagent' && declared && tool.title !== tool.toolName ? tool.title : undefined);
    const actor = asString(tool.rawInput.subagent_type);
    const sessionId = readToolChildSessionId(tool);
    const status =
      declared && tool.status !== 'failed'
        ? 'running'
        : deriveToolCallStatus(kind, tool.status, isTurnLive(tool.entry));
    const startedAtMs = tool.startedAtMs ?? entryStartMs(tool.entry);
    const endedAtMs =
      kind === 'subagent' && status === 'completed' ? finite(tool.entry.endedAt) : undefined;
    tasks.push({
      id: tool.toolCallId,
      kind,
      status,
      ...(tool.status !== undefined ? { rawStatus: tool.status } : {}),
      name:
        firstLine(description) ??
        firstLine(command) ??
        firstLine(prompt) ??
        actor ??
        (declared && tool.title !== tool.toolName ? firstLine(tool.title) : undefined) ??
        tool.toolCallId,
      ...(command !== undefined ? { command } : {}),
      terminalOutput: declared ? undefined : tool.terminalOutput,
      outputFile: declared?.outputFile,
      nativeTaskId: declared?.taskId,
      agentId: declared?.agentId,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(actor !== undefined ? { actor } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(endedAtMs !== undefined ? { endedAtMs } : {}),
      historyId: tool.entry.id,
      toolCallId: tool.toolCallId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      source: 'tool_call',
    });
  }

  applyClaudeTaskNotifications(tasks, notificationsByTaskId, notificationsByToolUseId);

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
  task: Pick<BackgroundTask, 'status' | 'startedAtMs' | 'endedAtMs' | 'usage'>,
  nowMs: number
): number | undefined {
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
