export type NativeSessionKind = 'codex' | 'grok';

export type NativeLiveEntry = {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolName: string | null;
};

export type NativeLiveCursor = {
  offset: number;
  entries: NativeLiveEntry[];
};

const RUNNING_CARD_STATUSES = new Set(['running', 'queued', 'waiting']);
const MAX_ENTRY_TEXT = 4000;

export function emptyNativeLiveCursor(): NativeLiveCursor {
  return { offset: 0, entries: [] };
}

export function nativeSessionKindFor(session: {
  wf?: { card?: string; harness?: string } | null;
  agentType?: string | null;
}): NativeSessionKind | null {
  if (!session.wf?.card) return null;
  const harness = session.wf.harness?.toLowerCase();
  if (harness === 'codex' || harness === 'grok') return harness;
  if (session.agentType === 'codex' || session.agentType === 'grok') return session.agentType;
  return null;
}

/**
 * A running card stays on the live file tail. The session document is written
 * once, after the card leaves running, queued, or waiting.
 */
export function sessionDocumentWriteAction(input: {
  cardStatus: string | null | undefined;
  alreadyWritten: boolean;
}): 'wait' | 'write-once' | 'skip' {
  if (input.alreadyWritten) return 'skip';
  if (!input.cardStatus || RUNNING_CARD_STATUSES.has(input.cardStatus)) return 'wait';
  return 'write-once';
}

export function shouldDeferSessionDocumentWrite(status: string | null | undefined): boolean {
  return status != null && RUNNING_CARD_STATUSES.has(status);
}

export function visibleNativeLiveEntries(
  entries: readonly NativeLiveEntry[],
  historyText: string
): NativeLiveEntry[] {
  const seen = new Set<string>();
  const visible: NativeLiveEntry[] = [];
  for (const entry of entries) {
    const identity = entry.id;
    // Same words can arrive again. Only a native file position id can hide a row.
    if (identity) {
      if (seen.has(identity) || historyText.includes(identity)) continue;
      seen.add(identity);
    }
    visible.push(entry);
  }
  return visible;
}

/**
 * The live strip is for a card that is still running. Once the card has a final
 * status and the session document holds the imported history, the strip would
 * replay the whole rollout under the same conversation, so it is hidden.
 * A finished card with an empty document keeps the strip: it is the only copy.
 */
export function nativeLiveStripVisible(input: {
  cardStatus: string | null | undefined;
  historyText: string;
}): boolean {
  if (!input.cardStatus || RUNNING_CARD_STATUSES.has(input.cardStatus)) return true;
  const history = input.historyText.trim();
  return history === '' || history === '[]';
}

export function applyNativeSessionText(
  cursor: NativeLiveCursor,
  unread: string,
  kind: NativeSessionKind
): { cursor: NativeLiveCursor; added: NativeLiveEntry[]; consumedBytes: number } {
  const newlineAt = unread.lastIndexOf('\n');
  if (newlineAt < 0) {
    return { cursor, added: [], consumedBytes: 0 };
  }
  const complete = unread.slice(0, newlineAt + 1);
  const consumedBytes = Buffer.byteLength(complete, 'utf8');
  const added: NativeLiveEntry[] = [];
  const lines = complete.split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const parsed = parseNativeSessionLine(line, kind);
    for (const entry of parsed) {
      added.push({
        ...entry,
        id: `${kind}:${cursor.offset}:${added.length}`,
        text: clip(entry.text),
      });
    }
  }
  if (added.length === 0) {
    return {
      cursor: { offset: cursor.offset, entries: cursor.entries },
      added: [],
      consumedBytes,
    };
  }
  return {
    cursor: { offset: cursor.offset, entries: cursor.entries.concat(added) },
    added,
    consumedBytes,
  };
}

function clip(text: string): string {
  if (text.length <= MAX_ENTRY_TEXT) return text;
  return text.slice(0, MAX_ENTRY_TEXT);
}

function parseNativeSessionLine(
  line: string,
  kind: NativeSessionKind
): Array<Omit<NativeLiveEntry, 'id'>> {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return [];
  }
  if (!row || typeof row !== 'object') return [];
  return kind === 'codex' ? parseCodexRow(row as Record<string, unknown>) : parseGrokRow(row as Record<string, unknown>);
}

export function parseCodexRow(row: Record<string, unknown>): Array<Omit<NativeLiveEntry, 'id'>> {
  if (row.type !== 'response_item' || !row.payload || typeof row.payload !== 'object') return [];
  const payload = row.payload as Record<string, unknown>;
  if (payload.type === 'message') {
    if (payload.role !== 'user' && payload.role !== 'assistant') return [];
    const text =
      payload.role === 'user'
        ? contentText(withoutCodexInjectedParts(payload.content))
        : contentText(payload.content);
    if (!text) return [];
    return [{ role: payload.role, text, toolName: null }];
  }
  if (payload.type === 'custom_tool_call' || payload.type === 'function_call') {
    const toolName = typeof payload.name === 'string' && payload.name ? payload.name : 'tool';
    const text = toolInputText(payload.input ?? payload.arguments) || toolName;
    return [{ role: 'tool', text, toolName }];
  }
  if (payload.type === 'custom_tool_call_output' || payload.type === 'function_call_output') {
    const text = typeof payload.output === 'string' ? payload.output.trim() : contentText(payload.output);
    if (!text) return [];
    return [{ role: 'tool', text, toolName: null }];
  }
  return [];
}

/**
 * Codex stores context it injects itself (AGENTS.md, environment, sub-agent
 * notices) as user-role rows. Nobody typed them, so they are not user speech.
 */
const CODEX_INJECTED_USER_TEXT =
  /^(?:# AGENTS\.md instructions\b|<(?:INSTRUCTIONS|user_instructions|environment_context|subagent_notification|turn_aborted|user_shell_command|skills_instructions|permissions instructions|collaboration_mode|system-reminder)[\s>])/;

export function isCodexInjectedUserText(text: string): boolean {
  return CODEX_INJECTED_USER_TEXT.test(text.trimStart());
}

function withoutCodexInjectedParts(content: unknown): unknown {
  if (typeof content === 'string') return isCodexInjectedUserText(content) ? '' : content;
  if (!Array.isArray(content)) return content;
  return content.filter((part) => {
    const text =
      typeof part === 'string'
        ? part
        : part && typeof part === 'object'
          ? ((part as Record<string, unknown>).text ?? (part as Record<string, unknown>).content)
          : null;
    return typeof text !== 'string' || !isCodexInjectedUserText(text);
  });
}

function parseGrokRow(row: Record<string, unknown>): Array<Omit<NativeLiveEntry, 'id'>> {
  const type = typeof row.type === 'string' ? row.type : '';
  if (type === 'system' || type === 'reasoning') return [];
  if (type === 'tool_result') {
    const text = contentText(row.content);
    if (!text) return [];
    return [{ role: 'tool', text, toolName: null }];
  }
  const role = type === 'user' || type === 'assistant' ? type : row.role === 'user' || row.role === 'assistant' ? row.role : null;
  if (!role) return [];
  if (role === 'user' && row.synthetic_reason) return [];
  const entries: Array<Omit<NativeLiveEntry, 'id'>> = [];
  const text = contentText(row.content);
  if (text) entries.push({ role, text, toolName: null });
  if (role === 'assistant' && Array.isArray(row.tool_calls)) {
    for (const call of row.tool_calls) {
      if (!call || typeof call !== 'object') continue;
      const record = call as Record<string, unknown>;
      const toolName = typeof record.name === 'string' && record.name ? record.name : 'tool';
      const callText = toolInputText(record.arguments) || toolName;
      entries.push({ role: 'tool', text: callText, toolName });
    }
  }
  return entries;
}

function toolInputText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.trim()) parts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (typeof record.text === 'string' && record.text.trim()) parts.push(record.text);
    else if (typeof record.content === 'string' && record.content.trim()) parts.push(record.content);
  }
  return parts.join('\n').trim();
}
