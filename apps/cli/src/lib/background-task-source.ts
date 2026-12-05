import {
  ClaudeCodeMetaSchema,
  isRecord,
  parseClaudeBackgroundTaskResult,
  parseLodyTaskMeta,
  type AcpSessionNotification,
  type SessionHistoryInput,
} from '@lody/shared';

export type BackgroundTaskSource = NonNullable<ReturnType<typeof parseClaudeBackgroundTaskResult>>;

function isLaunchingTool(name: string | null | undefined): boolean {
  return name === 'Agent' || name === 'Task' || name === 'Bash';
}

export function resolveBackgroundTaskSourceFromHistory(
  history: readonly Pick<SessionHistoryInput, 'role' | 'items'>[],
  taskId: string
): BackgroundTaskSource | undefined {
  let source: BackgroundTaskSource | undefined;
  for (const entry of history) {
    if (entry.role !== 'assistant') continue;
    for (const item of entry.items ?? []) {
      const candidate =
        item.type === 'subagent_task' && item.taskId === taskId && item.taskKind !== 'scheduled'
          ? parseClaudeBackgroundTaskResult(item)
          : item.type === 'tool_call' &&
              item.status !== 'failed' &&
              isLaunchingTool(item.toolName ?? item.title)
            ? parseClaudeBackgroundTaskResult([item.rawOutput, item.content])
            : undefined;
      if (candidate?.taskId !== taskId) continue;
      if (!candidate.agentId && source?.outputFile === candidate.outputFile) continue;
      source = candidate;
    }
  }
  return source;
}

export function readClaudeBackgroundTaskSource(
  update: AcpSessionNotification['update']
): BackgroundTaskSource | undefined {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;

  const task = parseLodyTaskMeta(update._meta);
  if (task && task.taskKind !== 'scheduled') {
    const lifecycleOutput = isRecord(update.rawOutput) ? update.rawOutput.lodyTask : undefined;
    return parseClaudeBackgroundTaskResult([task, lifecycleOutput]);
  }
  if (update.status === 'failed') return;

  const lody = update._meta?.lody;
  const toolName = isRecord(lody) && typeof lody.toolName === 'string' ? lody.toolName : undefined;
  const legacyMeta = ClaudeCodeMetaSchema.safeParse(update._meta);
  const claude = legacyMeta.success ? legacyMeta.data.claudeCode : undefined;
  if (!isLaunchingTool(toolName ?? claude?.toolName ?? update.title)) return;
  return parseClaudeBackgroundTaskResult([update.rawOutput, claude?.toolResponse, update.content]);
}
