import type { SessionId } from '@lody/shared';

import { fetchSessionFileTextFromMachine } from './session-file-download';

/**
 * Subagent conversation transcripts for the background-task detail view.
 *
 * The CLI archives each Claude Code Task subagent's transcript into the
 * session file blob store under a deterministic fileId derived from the
 * parent Task tool call id (see
 * apps/cli/src/agent/claude-subagent-transcript-archive.ts), so this module
 * reads it over the existing session/file-get Machine RPC path.
 */

export const CLAUDE_SUBAGENT_TRANSCRIPT_FILE_PREFIX = 'claude-subagent-';

/** Transcript fetch ceiling: JSONL conversations are text and well under this. */
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
const SAFE_FILE_ID_RE = /^[A-Za-z0-9._-]+$/;
const MAX_ENTRY_TEXT = 8_000;
const MAX_INPUT_PREVIEW = 1_200;

export type SubagentTranscriptEntry =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'thought'; text: string }
  | { kind: 'tool_call'; toolName: string; inputPreview: string }
  | { kind: 'tool_result'; text: string };

export type SubagentTranscriptTask = {
  readonly id: string;
  readonly toolCallId?: string;
};

/**
 * Deterministic blob-store fileId for a subagent task's archived transcript.
 * Mirrors the CLI derivation; null when the id cannot form a safe fileId.
 */
export function claudeSubagentTranscriptFileId(task: SubagentTranscriptTask): string | null {
  const key = task.toolCallId ?? task.id;
  if (!key || !SAFE_FILE_ID_RE.test(key) || key === '.' || key === '..') {
    return null;
  }
  return CLAUDE_SUBAGENT_TRANSCRIPT_FILE_PREFIX + key;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : text.slice(0, max) + '…';

const safeJson = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
};

/** Claude tool_result content is either a string or a list of text blocks. */
const blockText = (content: unknown): string => {
  if (typeof content === 'string') {
    return content;
  }
  return asArray(content)
    .map((block) => {
      const record = asRecord(block);
      return typeof record?.text === 'string' ? record.text : '';
    })
    .filter((part) => part.length > 0)
    .join('\n');
};

/**
 * Parse a Claude Code subagent transcript JSONL into display entries. Every
 * line is foreign data: malformed lines and unknown block types are skipped.
 */
export function parseClaudeSubagentTranscript(jsonl: string): SubagentTranscriptEntry[] {
  const entries: SubagentTranscriptEntry[] = [];
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const record = asRecord(parsed);
    const message = asRecord(record?.message);
    if (!record || !message) {
      continue;
    }
    const content = message.content;
    if (record.type === 'user') {
      if (typeof content === 'string') {
        entries.push({ kind: 'user', text: truncate(content, MAX_ENTRY_TEXT) });
        continue;
      }
      for (const block of asArray(content)) {
        const item = asRecord(block);
        if (!item) {
          continue;
        }
        if (item.type === 'tool_result') {
          entries.push({
            kind: 'tool_result',
            text: truncate(blockText(item.content), MAX_ENTRY_TEXT),
          });
        } else if (item.type === 'text' && typeof item.text === 'string') {
          entries.push({ kind: 'user', text: truncate(item.text, MAX_ENTRY_TEXT) });
        }
      }
    } else if (record.type === 'assistant') {
      if (typeof content === 'string') {
        entries.push({ kind: 'assistant', text: truncate(content, MAX_ENTRY_TEXT) });
        continue;
      }
      for (const block of asArray(content)) {
        const item = asRecord(block);
        if (!item) {
          continue;
        }
        if (item.type === 'text' && typeof item.text === 'string') {
          entries.push({ kind: 'assistant', text: truncate(item.text, MAX_ENTRY_TEXT) });
        } else if (item.type === 'thinking' && typeof item.thinking === 'string') {
          entries.push({ kind: 'thought', text: truncate(item.thinking, MAX_ENTRY_TEXT) });
        } else if (item.type === 'tool_use' && typeof item.name === 'string') {
          entries.push({
            kind: 'tool_call',
            toolName: item.name,
            inputPreview: truncate(safeJson(item.input), MAX_INPUT_PREVIEW),
          });
        }
      }
    }
  }
  return entries;
}

export type SubagentTranscriptFetch =
  | { status: 'ready'; entries: SubagentTranscriptEntry[]; truncated: boolean }
  | { status: 'unavailable' };

/** Fetch and parse one subagent's archived transcript. Never throws. */
export async function fetchClaudeSubagentTranscript(args: {
  sessionId: SessionId;
  fileId: string;
}): Promise<SubagentTranscriptFetch> {
  const result = await fetchSessionFileTextFromMachine({
    sessionId: args.sessionId,
    fileId: args.fileId,
    maxTotalBytes: MAX_TRANSCRIPT_BYTES,
  });
  if (!result) {
    return { status: 'unavailable' };
  }
  return {
    status: 'ready',
    entries: parseClaudeSubagentTranscript(result.text),
    truncated: result.truncated,
  };
}
