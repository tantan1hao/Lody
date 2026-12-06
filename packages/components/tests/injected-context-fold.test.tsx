// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildHistoryReplayImport, type SessionHistoryParsed, type SessionId } from '@lody/shared';

import { MessageRowView } from '../src/components/ai-gui/view';
import {
  applyNativeSessionText,
  emptyNativeLiveCursor,
} from '../src/components/sessions/wf-native-session-live';
import { WfNativeSessionLiveList } from '../src/components/sessions/wf-native-session-live-list';
import { initI18n } from '../src/i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Native Codex response_item envelopes and markers observed in rollouts.
// All paths, rule bodies, and message contents below are synthetic.
const agents =
  '# AGENTS.md instructions for /example/project\n\n<INSTRUCTIONS>\nUse the project formatter.\n</INSTRUCTIONS>';
const bareAgents = agents.replace(' for /example/project', '');
const environment =
  '<environment_context>\n  <cwd>/example/project</cwd>\n  <shell>zsh</shell>\n</environment_context>';
const card =
  '【wf 任务 example｜第 1 轮】\n' + 'Review the example component.\n'.repeat(180) + 'End of card.';
const ordinary = '# A real user heading\n' + 'Please preserve my message.\n'.repeat(50);
const sessionId = 'test-session' as SessionId;

function codexMessage(role: 'developer' | 'user' | 'assistant', ...texts: string[]) {
  return {
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: texts.map((text) => ({
        type: role === 'assistant' ? 'output_text' : 'input_text',
        text,
      })),
    },
  };
}

describe('injected context in the conversation', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('zh_CN');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function renderNative(rows: readonly unknown[]) {
    const { added } = applyNativeSessionText(
      emptyNativeLiveCursor(),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
      'codex'
    );
    await act(async () => root.render(<WfNativeSessionLiveList entries={added} />));
  }

  it('shows only summary rows until the original context is opened', async () => {
    const permissions =
      '<permissions instructions>\nAllow the formatter.\n</permissions instructions>';
    const skills = '<skills_instructions>\nUse the formatter skill.\n</skills_instructions>';
    await renderNative([
      codexMessage('user', agents, environment, 'My request after the environment.'),
      codexMessage('developer', permissions, skills, 'Internal developer prose.'),
    ]);
    const details = [...host.querySelectorAll('details')];
    expect(details.map((row) => row.querySelector('summary')?.textContent)).toEqual([
      '已载入项目规则（AGENTS.md）',
      '已载入环境信息',
      '已载入环境信息',
      '已载入技能说明',
    ]);
    expect(host.textContent).toContain('My request after the environment.');
    expect(host.textContent).not.toContain('Internal developer prose.');
    for (const [index, text] of [agents, environment, permissions, skills].entries()) {
      const row = details[index]!;
      expect(row.open).toBe(false);
      expect(row.querySelector('pre')).toBeNull();
      await act(async () => row.querySelector('summary')!.click());
      expect(row.open).toBe(true);
      expect(row.querySelector('pre')?.textContent).toBe(text);
      await act(async () => row.querySelector('summary')!.click());
      expect(row.open).toBe(false);
      expect(row.querySelector('pre')).toBeNull();
    }
  });

  it('keeps an ordinary heading, reply and tool result out of the context fold', async () => {
    const mention = 'Please explain # AGENTS.md instructions as a heading.';
    const bareHeading = '# AGENTS.md instructions\n\nMy own prose without an injection block.';
    await renderNative([
      codexMessage('user', ordinary.trimEnd()),
      codexMessage('user', mention),
      codexMessage('user', bareHeading),
      codexMessage('assistant', agents),
      { type: 'response_item', payload: { type: 'function_call_output', output: environment } },
    ]);
    expect(host.querySelector('details')).toBeNull();
    expect([...host.querySelectorAll('pre')].map((row) => row.textContent)).toEqual([
      ordinary.trimEnd(),
      mention,
      bareHeading,
      agents,
      environment,
    ]);
  });

  it('folds imported Codex history while leaving locally authored messages alone', async () => {
    const message = {
      id: 'builtin:codex:example:turn:0:0123456789abcdef',
      role: 'user' as const,
      timestamp: '2026-12-04T00:00:00Z',
      status: 'handled' as const,
      items: [{ type: 'text' as const, text: agents }],
    };
    await act(async () =>
      root.render(
        <>
          <MessageRowView sessionId={sessionId} message={message} />
          <MessageRowView sessionId={sessionId} message={{ ...message, id: 'locally-authored' }} />
        </>
      )
    );
    expect(host.querySelectorAll('details')).toHaveLength(1);
    expect(host.querySelector('summary')?.textContent).toBe('已载入项目规则（AGENTS.md）');
    expect(host.lastElementChild?.textContent).toContain(agents);
  });

  it('folds adjacent context blocks that ACP replay concatenated into one history item', async () => {
    const prompt = 'Keep my actual request visible.';
    const { history } = buildHistoryReplayImport(
      [bareAgents, environment, prompt].map((text) => ({
        sessionId: 'example',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } },
      })),
      {
        acpSessionId: 'example',
        provider: { cliType: 'builtin', agentType: 'codex' },
        mode: 'imported_snapshot',
        createId: () => 'builtin:codex:example:turn:0:0123456789abcdef',
      }
    );
    const message = history[0] as SessionHistoryParsed;
    expect(message.items).toEqual([{ type: 'text', text: bareAgents + environment + prompt }]);
    await act(async () => root.render(<MessageRowView sessionId={sessionId} message={message} />));
    const details = [...host.querySelectorAll('details')];
    expect(details.map((row) => row.querySelector('summary')?.textContent)).toEqual([
      '已载入项目规则（AGENTS.md）',
      '已载入环境信息',
    ]);
    expect(host.textContent).toContain(prompt);
    await act(async () => details.forEach((row) => row.querySelector('summary')!.click()));
    expect(details.map((row) => row.querySelector('pre')?.textContent)).toEqual([
      bareAgents,
      environment,
    ]);
  });

  it.each([
    card,
    card.replace(
      '【wf 任务 example｜第 1 轮】',
      '你是这件结果的负责人：从现在一直做到下面的验证命令通过。'
    ),
  ])('keeps a native dispatch prompt folded with its full text available (%#)', async (prompt) => {
    await renderNative([codexMessage('user', prompt)]);
    expect(host.textContent).not.toContain('End of card.');
    const expand = host.querySelector('button')!;
    expect(expand.textContent).toBe('展开');
    await act(async () => expand.click());
    expect(host.textContent).toContain('End of card.');
  });

  it('keeps the card prompt folded with a localized 展开 button', async () => {
    await act(async () =>
      root.render(
        <MessageRowView
          sessionId={sessionId}
          message={{
            id: 'wf-card',
            role: 'user',
            timestamp: '2026-12-04T00:00:00Z',
            status: 'handled',
            items: [{ type: 'text', text: card }],
          }}
        />
      )
    );
    expect(host.textContent).not.toContain('End of card.');
    const expand = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === '展开'
    );
    expect(expand).toBeDefined();
    await act(async () => expand!.click());
    expect(host.textContent).toContain('End of card.');
  });
});
