import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import {
  GEMINI_DEFAULT_CONTEXT_WINDOW,
  localAntigravitySessionUsagePaths,
  parseLocalSessionUsageText,
  parseLocalTranscriptJsonl,
  readLocalAntigravitySessionUsage,
} from '../src/model-context-window';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'local-session-usage-'));
  dirs.push(dir);
  return dir;
}

function usageLog(total: string, contextWindow?: string): string {
  const size = contextWindow ? `,"contextWindow":"${contextWindow}"` : '';
  return `RAW WS MSG: {"usageUpdate":{"agents":[{"usage":{"promptTokenCount":"1","totalTokenCount":"${total}"${size}}}],"total":{"promptTokenCount":"1","totalTokenCount":"${total}"${size}}}}`;
}

describe('local antigravity session usage', () => {
  it('builds the four local session paths from a home directory and conversation id', () => {
    expect(localAntigravitySessionUsagePaths('/tmp/home', 'conv-1')).toEqual([
      '/tmp/home/.gemini/antigravity/conversations/conv-1.db',
      '/tmp/home/.gemini/antigravity/brain/conv-1/.system_generated/logs/transcript.jsonl',
      '/tmp/home/.gemini/antigravity-cli/conversations/conv-1.db',
      '/tmp/home/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl',
    ]);
    expect(localAntigravitySessionUsagePaths('/tmp/home', '../secret')).toEqual([]);
    expect(localAntigravitySessionUsagePaths('/tmp/home', '')).toEqual([]);
  });

  it('reads the last usageUpdate and defaults a missing window to the Gemini size', () => {
    const text = `${usageLog('10526')}\nnoise\n${usageLog('20000')}`;
    expect(
      parseLocalSessionUsageText(text, {
        agentType: 'antigravity-acp',
        modelId: 'gemini-3.1-pro-low',
      })
    ).toEqual({
      used: 20_000,
      size: GEMINI_DEFAULT_CONTEXT_WINDOW,
      modelId: 'gemini-3.1-pro-low',
    });
    expect(parseLocalSessionUsageText('permissions: skipping check for step 22')).toBeNull();
  });

  it('keeps an explicit context window from the usage record', () => {
    expect(parseLocalSessionUsageText(usageLog('80', '4096'))).toEqual({
      used: 80,
      size: 4096,
    });
  });

  it('reads usage embedded in a transcript jsonl content field', () => {
    const jsonl = [
      JSON.stringify({ type: 'GENERIC', content: usageLog('10526') }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'no token meter here' }),
      JSON.stringify({ type: 'GENERIC', content: usageLog('30000') }),
    ].join('\n');
    expect(parseLocalTranscriptJsonl(jsonl)).toEqual({
      used: 30_000,
      size: GEMINI_DEFAULT_CONTEXT_WINDOW,
    });
    expect(parseLocalTranscriptJsonl('{"content":"hello"}\n')).toBeNull();
  });

  it('reads usage stored in a conversation sqlite blob and prefers the first source that has it', () => {
    const home = tempDir();
    const id = 'conv-1';
    const [desktopDb, desktopTranscript, cliDb, cliTranscript] = localAntigravitySessionUsagePaths(
      home,
      id
    );
    mkdirSync(join(desktopDb, '..'), { recursive: true });
    const db = new DatabaseSync(desktopDb);
    db.exec('CREATE TABLE steps (step_payload BLOB)');
    db.prepare('INSERT INTO steps (step_payload) VALUES (?)').run(Buffer.from(usageLog('10526')));
    db.close();
    mkdirSync(join(desktopTranscript, '..'), { recursive: true });
    writeFileSync(desktopTranscript, `${JSON.stringify({ content: usageLog('99999') })}\n`, 'utf8');
    mkdirSync(join(cliDb, '..'), { recursive: true });
    mkdirSync(join(cliTranscript, '..'), { recursive: true });
    writeFileSync(cliTranscript, `${JSON.stringify({ content: usageLog('1') })}\n`, 'utf8');

    const readFile = (file: string): Uint8Array | null => {
      try {
        return readFileSync(file);
      } catch {
        return null;
      }
    };

    expect(
      readLocalAntigravitySessionUsage({
        homeDir: home,
        conversationId: id,
        readFile,
        model: { agentType: 'antigravity-acp', modelId: 'gemini-3.1-pro-low' },
      })
    ).toEqual({
      used: 10_526,
      size: GEMINI_DEFAULT_CONTEXT_WINDOW,
      modelId: 'gemini-3.1-pro-low',
    });

    rmSync(desktopDb);
    expect(
      readLocalAntigravitySessionUsage({
        homeDir: home,
        conversationId: id,
        readFile,
      })
    ).toEqual({ used: 99_999, size: GEMINI_DEFAULT_CONTEXT_WINDOW });
  });
});
