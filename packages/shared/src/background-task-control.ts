import { z } from 'zod';

const session = { sessionId: z.string().trim().min(1) };
const task = { ...session, taskId: z.string().trim().min(1) };
export const BACKGROUND_TASK_OUTPUT_BYTES = 64 * 1024;

export const BackgroundTaskControlRequestSchema = z.discriminatedUnion('action', [
  z.object({ ...session, action: z.literal('capabilities') }).strict(),
  z.object({ ...task, action: z.literal('stop') }).strict(),
  z
    .object({
      ...task,
      action: z.literal('output'),
      cursor: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({ ...task, action: z.literal('send'), text: z.string().trim().min(1).max(64_000) })
    .strict(),
]);

export const BackgroundTaskControlResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    canStop: z.boolean().optional(),
    canSend: z.boolean().optional(),
    requested: z.boolean().optional(),
    output: z
      .object({ text: z.string(), cursor: z.number().int().nonnegative(), reset: z.boolean() })
      .optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export type BackgroundTaskControlRequest = z.infer<typeof BackgroundTaskControlRequestSchema>;
export type BackgroundTaskControlResponse = z.infer<typeof BackgroundTaskControlResponseSchema>;

const NativeTaskId = z.string().regex(/^[\w-]+$/);

const ToolResultFields = z.object({
  taskId: NativeTaskId.optional(),
  task_id: NativeTaskId.optional(),
  backgroundTaskId: NativeTaskId.optional(),
  backgroundOutputPath: z.string().optional(),
  agentId: NativeTaskId.optional(),
  outputFile: z.string().optional(),
  output_file: z.string().optional(),
  text: z.string().optional(),
  output: z.unknown().optional(),
  content: z.unknown().optional(),
});

function collectToolResult(
  value: unknown,
  depth = 0
): (string | z.infer<typeof ToolResultFields>)[] {
  if (depth > 4) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value))
    return value.flatMap((item: unknown) => collectToolResult(item, depth + 1));
  const parsed = ToolResultFields.safeParse(value);
  if (!parsed.success) return [];
  return [
    parsed.data,
    ...collectToolResult(parsed.data.content, depth + 1),
    ...collectToolResult(parsed.data.output, depth + 1),
  ];
}

function commandLaunchId(text: string): string | undefined {
  return (
    /^Command running in background with ID: ([\w-]+)(?=[.\s]|$)/m.exec(text)?.[1] ??
    /^Command [^\r\n]*?was moved to the background \(ID: ([\w-]+)\)/m.exec(text)?.[1]
  );
}

export function parseClaudeCommandLaunch(value: unknown) {
  const results = collectToolResult(value);
  const structuredId = results.find(
    (result) => typeof result !== 'string' && result.backgroundTaskId
  );
  if (typeof structuredId === 'object')
    return {
      taskId: structuredId.backgroundTaskId,
      source: 'structured' as const,
      outputFile:
        structuredId.outputFile ?? structuredId.output_file ?? structuredId.backgroundOutputPath,
    };

  for (const result of results) {
    const text = typeof result === 'string' ? result : result.text;
    if (!text) continue;
    const taskId = commandLaunchId(text);
    if (taskId) {
      const outputFile = /Output is being written to: ([^\r\n]+?\.output)(?=[.\s]|$)/.exec(
        text
      )?.[1];
      return { taskId, outputFile, source: 'notice' as const };
    }
  }
  return undefined;
}

/** Claude publishes the source on the launching tool result, sometimes only as a notice. */
export function parseClaudeBackgroundTaskResult(value: unknown) {
  const results = collectToolResult(value);
  const records = results.filter((result) => typeof result !== 'string');
  const text = results
    .map((result) => (typeof result === 'string' ? result : (result.text ?? '')))
    .join('\n');
  const outputFile = records.find(
    (record) => record.outputFile || record.output_file || record.backgroundOutputPath
  );
  const path =
    outputFile?.outputFile ??
    outputFile?.output_file ??
    outputFile?.backgroundOutputPath ??
    text.match(
      /(?:Output is being written to:|^output_file:) *[`"']?(\/[^\r\n]+?\.output)[`"']?\.?(?=[\s\r\n]|$)/m
    )?.[1];
  const fileId = path?.match(/^\/[^\r\n]*\/tasks\/([\w-]+)\.output$/)?.[1];
  if (!path || !fileId) return undefined;
  const taskRecord = records.find(
    (record) => record.backgroundTaskId || record.taskId || record.task_id
  );
  const taskId =
    taskRecord?.backgroundTaskId ??
    taskRecord?.taskId ??
    taskRecord?.task_id ??
    commandLaunchId(text) ??
    text.match(/^task[_ ]?id: ([\w-]+)/im)?.[1] ??
    fileId;
  if (taskId !== fileId) return undefined;
  const agentId =
    records.find((record) => record.agentId)?.agentId ?? text.match(/^agentId:\s*([\w-]+)/m)?.[1];
  return { taskId, agentId, outputFile: path };
}

export type ClaudeTaskNotificationRecord = {
  taskId: string;
  toolUseId?: string;
  outputFile?: string;
  status: 'completed' | 'failed' | 'killed' | 'stopped';
  summary?: string;
};

const TASK_NOTIFICATION_BLOCK = /<task-notification>\s*([\s\S]*?)\s*<\/task-notification>/g;
const TASK_NOTIFICATION_TAG = /<(task-id|tool-use-id|output-file|status|summary)>([\s\S]*?)<\/\1>/;

/**
 * Parse the <task-notification> blocks Claude Code appends to the transcript when a
 * background task settles. One text payload can carry several blocks (Claude merges
 * consecutive notifications into one user message on replay), so this returns a list.
 */
export function parseClaudeTaskNotifications(text: string): ClaudeTaskNotificationRecord[] {
  const records: ClaudeTaskNotificationRecord[] = [];
  for (const match of text.matchAll(TASK_NOTIFICATION_BLOCK)) {
    const tags = new Map<string, string>();
    for (const line of match[1]!.split('\n')) {
      const tag = TASK_NOTIFICATION_TAG.exec(line.trim());
      if (tag) tags.set(tag[1]!, tag[2]!.trim());
    }
    const taskId = tags.get('task-id');
    const status = tags.get('status');
    if (!taskId || !NativeTaskId.safeParse(taskId).success) continue;
    if (
      status !== 'completed' &&
      status !== 'failed' &&
      status !== 'killed' &&
      status !== 'stopped'
    ) {
      continue;
    }
    records.push({
      taskId,
      ...(tags.has('tool-use-id') ? { toolUseId: tags.get('tool-use-id') } : {}),
      ...(tags.has('output-file') ? { outputFile: tags.get('output-file') } : {}),
      status,
      ...(tags.has('summary') ? { summary: tags.get('summary') } : {}),
    });
  }
  return records;
}

/** Claude reports a background command's exit code only inside the notification summary. */
export function parseClaudeBackgroundTaskExitCode(summary: string | undefined): number | undefined {
  const exitCode = /(?:exit code|exit status) (\d+)/i.exec(summary ?? '')?.[1];
  if (exitCode === undefined) return undefined;
  const value = Number.parseInt(exitCode, 10);
  return Number.isFinite(value) ? value : undefined;
}

export function buildBackgroundTaskGuidance(action: 'stop' | 'send', id: string, text?: string) {
  const target = NativeTaskId.parse(id);
  if (action === 'stop') {
    return `Call TaskStop with these arguments: ${JSON.stringify({ task_id: target })}`;
  }
  return `Call SendMessage with these arguments. Deliver the message verbatim: ${JSON.stringify({ to: target, message: text })}`;
}
