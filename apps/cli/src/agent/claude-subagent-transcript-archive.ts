import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { copyIntoSessionFileBlobStore } from '@/lib/session-file-blob-store';

/**
 * Archives a Claude Code subagent's local transcript into the session file
 * blob store so the renderer can read it over the existing session/file-get
 * Machine RPC path.
 *
 * Claude Code writes each Task subagent's conversation to
 * ~/.claude/projects/<project>/<parent-session>/subagents/agent-<id>.jsonl
 * with a sibling agent-<id>.meta.json whose toolUseId names the parent Task
 * tool call. That tool call id is the join key Lody already persists as the
 * subagent task's toolUseId, so the archived fileId is derived from it and
 * the panel can fetch it without any new persisted schema field.
 */

export const CLAUDE_SUBAGENT_TRANSCRIPT_FILE_PREFIX = 'claude-subagent-';

/** Overrides ~/.claude/projects for tests and non-standard installs. */
export const CLAUDE_PROJECTS_ROOT_ENV_VAR = 'LODY_CLAUDE_PROJECTS_ROOT';

const SAFE_FILE_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_SESSION_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

export type ClaudeSubagentTranscriptArchiveResult = {
  copied: boolean;
  reason?: string;
};

/**
 * Deterministic blob-store fileId for a subagent task's archived transcript.
 * Must stay in sync with the renderer's derivation in
 * packages/components/src/lib/subagent-transcript.ts.
 */
export function claudeSubagentTranscriptFileId(toolUseId: string): string | null {
  if (!SAFE_FILE_ID_RE.test(toolUseId) || toolUseId === '.' || toolUseId === '..') {
    return null;
  }
  return CLAUDE_SUBAGENT_TRANSCRIPT_FILE_PREFIX + toolUseId;
}

function getClaudeProjectsRoot(homeDir?: string): string {
  const configured = process.env[CLAUDE_PROJECTS_ROOT_ENV_VAR];
  if (configured && configured.trim().length > 0) {
    return path.resolve(configured.trim());
  }
  return path.join(homeDir ?? os.homedir(), '.claude', 'projects');
}

/** Session ids are interpolated into a path, so only plain ids are accepted. */
function safeSessionDirCandidates(ids: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!id || !SAFE_SESSION_DIR_RE.test(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function findTranscriptByToolUseId(
  projectsRoot: string,
  sessionIds: readonly string[],
  toolUseId: string
): string | null {
  let projectNames: readonly string[];
  try {
    projectNames = fs
      .readdirSync(projectsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  for (const sessionId of sessionIds) {
    for (const projectName of projectNames) {
      const subagentsDir = path.join(projectsRoot, projectName, sessionId, 'subagents');
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(subagentsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.meta.json')) {
          continue;
        }
        let meta: unknown;
        try {
          meta = JSON.parse(fs.readFileSync(path.join(subagentsDir, entry.name), 'utf8'));
        } catch {
          continue;
        }
        const record =
          meta && typeof meta === 'object' && !Array.isArray(meta)
            ? (meta as { toolUseId?: unknown })
            : undefined;
        if (record?.toolUseId !== toolUseId) {
          continue;
        }
        const transcriptPath = path.join(
          subagentsDir,
          entry.name.slice(0, -'.meta.json'.length) + '.jsonl'
        );
        try {
          if (fs.statSync(transcriptPath).isFile()) {
            return transcriptPath;
          }
        } catch {
          continue;
        }
      }
    }
  }
  return null;
}

/**
 * Copy the subagent transcript that a Task tool call spawned into the session
 * file blob store. Best-effort by design: the caller treats every miss as a
 * debug-level no-op, never as a task failure.
 */
export async function archiveClaudeSubagentTranscript(args: {
  acpSessionId?: string;
  /** Claude's per-message session id, when the adapter sends one. */
  messageSessionId?: string;
  toolUseId: string;
  workspaceId: string;
  sessionId: string;
  homeDir?: string;
}): Promise<ClaudeSubagentTranscriptArchiveResult> {
  const fileId = claudeSubagentTranscriptFileId(args.toolUseId);
  if (!fileId) {
    return { copied: false, reason: 'unsafe-tool-use-id' };
  }
  const sessionIds = safeSessionDirCandidates([args.acpSessionId, args.messageSessionId]);
  if (sessionIds.length === 0) {
    return { copied: false, reason: 'no-session-id' };
  }
  const projectsRoot = getClaudeProjectsRoot(args.homeDir);
  const sourcePath = findTranscriptByToolUseId(projectsRoot, sessionIds, args.toolUseId);
  if (!sourcePath) {
    return { copied: false, reason: 'transcript-not-found' };
  }
  try {
    await copyIntoSessionFileBlobStore({
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      fileId,
      sourcePath,
      homeDir: args.homeDir,
    });
  } catch (error) {
    return {
      copied: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return { copied: true };
}
