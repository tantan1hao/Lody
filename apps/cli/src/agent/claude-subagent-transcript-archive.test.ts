import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  archiveClaudeSubagentTranscript,
  claudeSubagentTranscriptFileId,
  CLAUDE_PROJECTS_ROOT_ENV_VAR,
} from './claude-subagent-transcript-archive';
import { readSessionFileBlobRange } from '@/lib/session-file-blob-store';

const makeHome = async (): Promise<string> => {
  const home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wf-subagent-archive-'));
  process.env[CLAUDE_PROJECTS_ROOT_ENV_VAR] = path.join(home, '.claude', 'projects');
  return home;
};

const writeSubagent = (home: string, sessionId: string, toolUseId: string, text: string) => {
  const dir = path.join(home, '.claude', 'projects', '-Users-x', sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'agent-a1.meta.json'),
    JSON.stringify({ agentType: 'Explore', description: 'd', toolUseId })
  );
  fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), text);
};

describe('claudeSubagentTranscriptFileId', () => {
  it('derives a safe fileId from the tool use id', () => {
    expect(claudeSubagentTranscriptFileId('toolu_01ABCdef-123')).toBe(
      'claude-subagent-toolu_01ABCdef-123'
    );
  });

  it('rejects ids that cannot form a safe fileId', () => {
    expect(claudeSubagentTranscriptFileId('bad/id')).toBeNull();
    expect(claudeSubagentTranscriptFileId('..')).toBeNull();
  });
});

describe('archiveClaudeSubagentTranscript', () => {
  const unsetEnv = () => {
    delete process.env[CLAUDE_PROJECTS_ROOT_ENV_VAR];
  };
  afterEach(unsetEnv);

  it('copies the matching subagent transcript into the session file blob store', async () => {
    const home = await makeHome();
    const transcript = JSON.stringify({ type: 'user', message: { content: 'hi' } }) + '\n';
    writeSubagent(home, 'b9ac0d8c-3c3e-4a31-9711-8b18610e8a74', 'toolu_1', transcript);

    const result = await archiveClaudeSubagentTranscript({
      acpSessionId: 'b9ac0d8c-3c3e-4a31-9711-8b18610e8a74',
      toolUseId: 'toolu_1',
      workspaceId: 'lw_ws',
      sessionId: 'sess-1',
      homeDir: home,
    });

    expect(result.copied).toBe(true);
    const stored = await readSessionFileBlobRange({
      workspaceId: 'lw_ws',
      sessionId: 'sess-1',
      fileId: 'claude-subagent-toolu_1',
      offset: 0,
      maxBytes: 1024,
      homeDir: home,
    });
    expect(stored?.bytes.toString('utf8')).toBe(transcript);
  });

  it('falls back to the message session id and reports misses without throwing', async () => {
    const home = await makeHome();
    writeSubagent(home, '11111111-2222-3333-4444-555555555555', 'toolu_2', '{}\n');

    const viaMessageSession = await archiveClaudeSubagentTranscript({
      messageSessionId: '11111111-2222-3333-4444-555555555555',
      toolUseId: 'toolu_2',
      workspaceId: 'lw_ws',
      sessionId: 'sess-1',
      homeDir: home,
    });
    expect(viaMessageSession.copied).toBe(true);

    const notFound = await archiveClaudeSubagentTranscript({
      acpSessionId: '99999999-9999-9999-9999-999999999999',
      toolUseId: 'toolu_missing',
      workspaceId: 'lw_ws',
      sessionId: 'sess-1',
      homeDir: home,
    });
    expect(notFound).toEqual({ copied: false, reason: 'transcript-not-found' });

    const noSession = await archiveClaudeSubagentTranscript({
      toolUseId: 'toolu_3',
      workspaceId: 'lw_ws',
      sessionId: 'sess-1',
      homeDir: home,
    });
    expect(noSession).toEqual({ copied: false, reason: 'no-session-id' });
  });

  it('rejects session ids that could escape the projects root', async () => {
    const home = await makeHome();
    const result = await archiveClaudeSubagentTranscript({
      acpSessionId: '../../etc',
      toolUseId: 'toolu_4',
      workspaceId: 'lw_ws',
      sessionId: 'sess-1',
      homeDir: home,
    });
    expect(result).toEqual({ copied: false, reason: 'no-session-id' });
  });
});
