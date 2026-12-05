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

/** Claude publishes the source on the launching tool result, sometimes only as a notice. */
export function parseClaudeBackgroundTaskResult(value: unknown) {
  const results = collectToolResult(value);
  const records = results.filter((result) => typeof result !== 'string');
  const text = results
    .map((result) => (typeof result === 'string' ? result : (result.text ?? '')))
    .join('\n');
  const outputFile = records.find((record) => record.outputFile || record.output_file);
  const path =
    outputFile?.outputFile ??
    outputFile?.output_file ??
    text.match(
      /(?:^|\n)(?:Command running in background with ID: [\w-]+\. )?Output is being written to: *[`"']?(\/[^\r\n]+?\.output)[`"']?\.? *(?=\r?$)/m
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
    text.match(/^Command running in background with ID: ([\w-]+)\./m)?.[1] ??
    text.match(/^task[_ ]?id: ([\w-]+)/im)?.[1] ??
    fileId;
  if (taskId !== fileId) return undefined;
  const agentId =
    records.find((record) => record.agentId)?.agentId ?? text.match(/^agentId:\s*([\w-]+)/m)?.[1];
  return { taskId, agentId, outputFile: path };
}

export function buildBackgroundTaskGuidance(action: 'stop' | 'send', id: string, text?: string) {
  const target = NativeTaskId.parse(id);
  if (action === 'stop') {
    return `Call TaskStop with these arguments: ${JSON.stringify({ task_id: target })}`;
  }
  return `Call SendMessage with these arguments. Deliver the message verbatim: ${JSON.stringify({ to: target, message: text })}`;
}
