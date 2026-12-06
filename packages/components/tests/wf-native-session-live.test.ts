// @vitest-environment jsdom

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';

import { WfNativeSessionLiveList } from '../src/components/sessions/wf-native-session-live-list';
import {
  emptyNativeLiveCursor,
  sessionDocumentWriteAction,
  visibleNativeLiveEntries,
} from '../src/components/sessions/wf-native-session-live';
import {
  findNativeSessionFile,
  readNativeSessionFile,
  readNativeSessionLive,
} from '../src/components/sessions/wf-native-session-live-file';

const CODEX_ID = '11111111-2222-4333-8444-555555555555';
const GROK_ID = 'grok-live-session';

function writeLines(filePath: string, lines: string[]) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function appendLines(filePath: string, lines: string[]) {
  fs.appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

describe('wf native session live read', () => {
  const temps: string[] = [];
  let root: Root | null = null;
  let mount: HTMLDivElement | null = null;

  afterEach(() => {
    root?.unmount();
    root = null;
    mount?.remove();
    mount = null;
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('preserves foldable context and user speech through the native file reader', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-native-session-'));
    temps.push(dir);
    const codexFile = path.join(dir, `rollout-2026-12-01T00-00-00-${CODEX_ID}.jsonl`);
    const userRow = (parts: string[]) =>
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: parts.map((text) => ({ type: 'input_text', text })),
        },
      });
    const projectRules =
      '# AGENTS.md instructions for /work\n\n<INSTRUCTIONS>\n' +
      'Use the project formatter.\n'.repeat(200) +
      '</INSTRUCTIONS>';
    const environment = '<environment_context>\n  <cwd>/work</cwd>\n</environment_context>';
    const cardPrompt = '【wf 任务 example｜第 1 轮】\n' + 'Review the example component.\n'.repeat(180) + 'End of card.';
    writeLines(codexFile, [
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'You are Codex' }],
        },
      }),
      userRow([projectRules, environment]),
      userRow([cardPrompt]),
      userRow(['<user_instructions>\n照规矩来\n</user_instructions>']),
      userRow(['<INSTRUCTIONS>\n旧格式\n</INSTRUCTIONS>']),
      userRow(['<subagent_notification>\n{"agent_path":"x","status":"completed"}\n</subagent_notification>']),
      userRow(['<environment_context>\n  <cwd>/work</cwd>\n</environment_context>', '第 2 轮：接着修']),
      userRow(['AGENTS.md 里的 <INSTRUCTIONS> 这段为什么会显示出来？']),
    ]);

    const read = readNativeSessionFile(codexFile, 'codex', emptyNativeLiveCursor());
    expect(read.added.map((entry) => [entry.role, entry.injectedContext ?? null, entry.text])).toEqual([
      ['user', 'project-rules', projectRules],
      ['user', 'environment', environment],
      ['user', null, cardPrompt],
      ['user', 'project-rules', '<INSTRUCTIONS>\n旧格式\n</INSTRUCTIONS>'],
      ['user', 'environment', environment],
      ['user', null, '第 2 轮：接着修'],
      ['user', null, 'AGENTS.md 里的 <INSTRUCTIONS> 这段为什么会显示出来？'],
    ]);
  });

  it('shows Codex and Grok lines appended to the native file without a full-replace timer', async () => {
    const interval = vi.spyOn(global, 'setInterval');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-native-session-'));
    temps.push(dir);
    const codexFile = path.join(
      dir,
      'codex',
      '2026',
      '12',
      '01',
      `rollout-2026-12-01T00-00-00-${CODEX_ID}.jsonl`
    );
    writeLines(codexFile, [
      JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, cwd: '/work' } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '看一下这轮构建有没有过' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec_command',
          call_id: 'call-1',
          input: '{"cmd":"pnpm test"}',
          status: 'completed',
        },
      }),
    ]);

    expect(findNativeSessionFile({ kind: 'codex', sessionId: CODEX_ID, roots: [path.join(dir, 'codex')] })).toBe(
      fs.realpathSync(codexFile)
    );
    const first = readNativeSessionFile(codexFile, 'codex', emptyNativeLiveCursor());
    expect(first.added.map((entry) => entry.text)).toEqual([
      '看一下这轮构建有没有过',
      '{"cmd":"pnpm test"}',
    ]);
    expect(first.added[1]?.toolName).toBe('exec_command');

    const partial =
      '{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"构建已经通过，可以收尾"}]}}';
    fs.appendFileSync(codexFile, partial, 'utf8');
    const mid = readNativeSessionFile(codexFile, 'codex', first.cursor);
    expect(mid.added).toEqual([]);
    expect(mid.cursor.entries).toEqual(first.cursor.entries);

    fs.appendFileSync(codexFile, '\n', 'utf8');
    appendLines(codexFile, [
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-1',
          output: [{ type: 'output_text', text: '1 passed' }],
        },
      }),
    ]);
    const grown = readNativeSessionFile(codexFile, 'codex', mid.cursor);
    expect(grown.added.map((entry) => entry.text)).toEqual(['构建已经通过，可以收尾', '1 passed']);
    expect(grown.added[0]?.role).toBe('assistant');
    expect(grown.added[1]?.role).toBe('tool');

    const grokFile = path.join(dir, 'grok', 'cwd-key', GROK_ID, 'chat_history.jsonl');
    writeLines(grokFile, [
      JSON.stringify({ type: 'user', content: [{ type: 'text', text: '查一下端口' }] }),
      JSON.stringify({
        type: 'assistant',
        content: '先看监听',
        tool_calls: [{ id: 't1', name: 'bash', arguments: '{"command":"lsof -i"}' }],
      }),
    ]);
    const grokCursor = readNativeSessionFile(grokFile, 'grok', emptyNativeLiveCursor()).cursor;
    const watched = await readNativeSessionLive({
      kind: 'grok',
      sessionId: GROK_ID,
      roots: [path.join(dir, 'grok')],
      cursor: grokCursor,
      cardStatus: 'running',
      waitMs: 1000,
      waitForGrowth: async (filePath) => {
        appendLines(filePath, [
          JSON.stringify({ type: 'tool_result', tool_call_id: 't1', content: 'node 4321' }),
          JSON.stringify({ type: 'assistant', content: '端口上是 node' }),
        ]);
        return true;
      },
    });
    expect(watched.added.map((entry) => entry.text)).toEqual(['node 4321', '端口上是 node']);
    expect(watched.added[0]?.role).toBe('tool');
    expect(sessionDocumentWriteAction({ cardStatus: watched.cardStatus, alreadyWritten: false })).toBe(
      'wait'
    );
    expect(sessionDocumentWriteAction({ cardStatus: 'pass', alreadyWritten: false })).toBe('write-once');
    expect(sessionDocumentWriteAction({ cardStatus: 'pass', alreadyWritten: true })).toBe('skip');

    const visible = visibleNativeLiveEntries(
      grown.cursor.entries,
      JSON.stringify([{ text: '看一下这轮构建有没有过' }])
    );
    expect(visible.some((entry) => entry.text === '看一下这轮构建有没有过')).toBe(true);
    expect(visible.some((entry) => entry.text === '构建已经通过，可以收尾')).toBe(true);
    const userEntry = grown.cursor.entries.find((entry) => entry.role === 'user');
    const hiddenByPosition = visibleNativeLiveEntries(
      grown.cursor.entries,
      JSON.stringify([userEntry?.id])
    );
    expect(hiddenByPosition.some((entry) => entry.id === userEntry?.id)).toBe(false);
    expect(hiddenByPosition.some((entry) => entry.text === '构建已经通过，可以收尾')).toBe(true);

    mount = document.createElement('div');
    document.body.appendChild(mount);
    root = createRoot(mount);
    await act(async () => {
      root?.render(React.createElement(WfNativeSessionLiveList, { entries: visible }));
    });
    expect(mount.querySelector('[data-wf-native-session-live="true"]')?.textContent).toContain(
      '构建已经通过，可以收尾'
    );
    expect(mount.querySelector('[data-native-live-tool="exec_command"]')?.textContent).toBe(
      'exec_command'
    );
    expect(interval).not.toHaveBeenCalled();
    interval.mockRestore();
  });
});
