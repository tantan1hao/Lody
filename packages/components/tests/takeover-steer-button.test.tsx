// @vitest-environment jsdom

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@lody/shared';

vi.mock('@posthog/react', () => ({ usePostHog: () => null }));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ workspaceName: 'workspace' }),
}));

vi.mock('../src/components/mentions/mention-session-source', async (importOriginal) => ({
  ...(await importOriginal()),
  useSessionMentionItems: () => [],
}));

vi.mock('../src/components/mentions/mention-agent-role-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRoleMentionItems: () => [],
}));

vi.mock('../src/components/chat/chat-composer', async () => {
  const React = await import('react');
  return {
    ChatComposer: (props: { primaryAction?: import('react').ReactNode }) =>
      React.createElement('div', { 'data-testid': 'composer' }, props.primaryAction),
  };
});

vi.mock('../src/components/sessions/desktop-run-config-menu', async () => {
  const React = await import('react');
  return {
    DesktopPermissionModeButton: () => React.createElement('div'),
    DesktopRunConfigMenu: () => null,
  };
});
vi.mock('../src/hooks/use-session-agent-role', () => ({
  useSessionAgentRole: () => ({ items: [], selectedRoleId: null, onSelect: () => undefined }),
}));
vi.mock('../src/components/mobile/mobile-session-run-config', () => ({
  MobileSessionRunConfig: () => null,
}));
vi.mock('../src/components/sessions/session-usage-popover', () => ({
  SessionUsagePopover: () => null,
}));
vi.mock('../src/hooks/use-code-collab-requested-role', () => ({
  useCodeCollabRequestedRole: () => null,
}));
vi.mock('../src/hooks/use-code-collab-session-file-provider', () => ({
  useCodeCollabSessionFileProvider: () => ({ status: 'idle', provider: null, message: null }),
}));

import { SessionChatInputArea } from '../src/components/sessions/session-chat-input-area';
import { dispatchWfManagedInput } from '../src/components/sessions/session-chat-interface';
import { takeoverWfSession, type WfSteerReply } from '../src/components/sessions/wf-steer-takeover';
import { runWfSteer } from '../../../apps/electron/src/main/wf-steer';
import { TestCloudPlatformProvider } from './test-platform';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function session(extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'session-1',
    userId: 'user-1',
    machineId: 'machine-1',
    cliType: 'builtin',
    agentType: 'claude-code',
    status: { type: 'idle' },
    isArchived: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  } as SessionMeta;
}

function takeoverDeps(reply: WfSteerReply) {
  const steer = vi.fn(async () => reply);
  const fallback = vi.fn(async () => true);
  const onFallback = vi.fn();
  return { steer, fallback, onFallback };
}

describe('takeover steer button', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
  });

  const renderComposer = async (value: SessionMeta) => {
    await act(async () => {
      root?.render(
        createElement(
          TestCloudPlatformProvider,
          null,
          createElement(SessionChatInputArea, {
            session: value,
            sessionLocalProjectRootPath: null,
            isMachineRemoved: false,
            isAgentBusy: true,
            canStopAgent: true,
            isDark: false,
            isEmptyConversation: false,
            selectedModeId: null,
            selectedModelId: null,
            modeOptions: [],
            modelOptions: [],
            onModeChange: () => undefined,
            onModelChange: () => undefined,
            onSendMessage: async () => true,
            onStop: () => undefined,
            onRemoveQueueItem: async () => undefined,
          })
        )
      );
    });
  };

  it('labels a running wf session send button 直接插话', async () => {
    await renderComposer(session({ wf: { card: 'lody-1201-02', status: 'running' } }));
    const send = container?.querySelector('button[aria-label="直接插话"]');
    expect(send?.textContent).toContain('直接插话');
  });

  it('steers the raw text and never falls back to stop+resume when the steer lands', async () => {
    const deps = takeoverDeps({ ok: true, exitCode: 0 });
    const text = '  别动验收命令，先补一条测试  ';
    const result = await takeoverWfSession(deps, { card: 'lody-1201-02', text, running: true });

    expect(result.kind).toBe('steered');
    expect(deps.steer).toHaveBeenCalledTimes(1);
    expect(deps.steer).toHaveBeenCalledWith('lody-1201-02', text);
    expect(deps.fallback).not.toHaveBeenCalled();
    expect(deps.onFallback).not.toHaveBeenCalled();
  });

  it('falls back to stop+resume when wf steer exits 3', async () => {
    const deps = takeoverDeps({ ok: false, exitCode: 3, error: 'cannot steer' });
    const text = '把按钮改成直接插话';
    const result = await takeoverWfSession(deps, { card: 'lody-1201-02', text, running: true });

    expect(result.kind).toBe('fallback');
    expect(deps.steer).toHaveBeenCalledTimes(1);
    expect(deps.fallback).toHaveBeenCalledTimes(1);
    expect(deps.fallback).toHaveBeenCalledWith('lody-1201-02', text);
    expect(deps.onFallback).toHaveBeenCalledWith('没能插话，已停下续跑');
  });

  it('falls back when wf steer fails for any other reason', async () => {
    const deps = takeoverDeps({ ok: false, exitCode: null, error: 'spawn failed' });
    const result = await takeoverWfSession(deps, {
      card: 'lody-1201-02',
      text: '再说一句',
      running: true,
    });

    expect(result.kind).toBe('fallback');
    expect(deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('goes straight to stop+resume when the card is not running', async () => {
    const deps = takeoverDeps({ ok: true, exitCode: 0 });
    const result = await takeoverWfSession(deps, {
      card: 'lody-1201-02',
      text: '接着做',
      running: false,
    });

    expect(result.kind).toBe('fallback');
    expect(deps.steer).not.toHaveBeenCalled();
    expect(deps.fallback).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for empty input', async () => {
    for (const text of ['', '   ', '\n\t ']) {
      const deps = takeoverDeps({ ok: true, exitCode: 0 });
      const result = await takeoverWfSession(deps, {
        card: 'lody-1201-02',
        text,
        running: true,
      });
      expect(result.kind).toBe('empty');
      expect(deps.steer).not.toHaveBeenCalled();
      expect(deps.fallback).not.toHaveBeenCalled();
    }
  });
});

describe('wf send route', () => {
  const channel = (reply: WfSteerReply) => {
    const steer = vi.fn(async () => reply);
    const redirect = vi.fn(async () => true);
    const notify = vi.fn();
    return { steer, redirect, notify };
  };

  const running = { card: 'lody-1201-02', status: 'running' } as const;

  it('steers the running card through the chat send route without stopping it', async () => {
    const deps = channel({ ok: true, exitCode: 0 });
    const draft = '  第一行\n第二行  ';
    const accepted = await dispatchWfManagedInput({
      wfManaged: running as never,
      inputBlocks: [{ type: 'text', text: draft }],
      channel: deps,
    });

    expect(accepted).toBe(true);
    expect(deps.steer).toHaveBeenCalledWith('lody-1201-02', draft);
    expect(deps.redirect).not.toHaveBeenCalled();
    expect(deps.notify).toHaveBeenCalledWith('success', '已插进在跑的会话');
    expect(deps.notify).not.toHaveBeenCalledWith('warning', '没能插话，已停下续跑');
  });

  it('falls back to stop+resume on exit code 3 and says so once the command is sent', async () => {
    const deps = channel({ ok: false, exitCode: 3 });
    const accepted = await dispatchWfManagedInput({
      wfManaged: running as never,
      inputBlocks: [{ type: 'text', text: '把按钮改成直接插话' }],
      channel: deps,
    });

    expect(accepted).toBe(true);
    expect(deps.steer).toHaveBeenCalledTimes(1);
    expect(deps.redirect).toHaveBeenCalledWith('lody-1201-02', '把按钮改成直接插话');
    expect(deps.notify).toHaveBeenCalledWith('warning', '没能插话，已停下续跑');
  });

  it('stays silent about a completed fallback when the redirect never left Lody', async () => {
    const deps = channel({ ok: false, exitCode: 3 });
    deps.redirect.mockImplementation(async () => false);
    const accepted = await dispatchWfManagedInput({
      wfManaged: running as never,
      inputBlocks: [{ type: 'text', text: '测试一句' }],
      channel: deps,
    });

    expect(accepted).toBe(false);
    expect(deps.notify).not.toHaveBeenCalledWith('warning', '没能插话，已停下续跑');
  });

  it('sends nothing for whitespace-only input through the chat send route', async () => {
    for (const draft of ['', '   ', '\n\t ']) {
      const deps = channel({ ok: true, exitCode: 0 });
      const accepted = await dispatchWfManagedInput({
        wfManaged: running as never,
        inputBlocks: [{ type: 'text', text: draft }],
        channel: deps,
      });
      expect(accepted).toBe(false);
      expect(deps.steer).not.toHaveBeenCalled();
      expect(deps.redirect).not.toHaveBeenCalled();
    }
  });
});

describe('runWfSteer', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lody-wf-steer-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const script = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, '#!/bin/sh\n' + body + '\n', 'utf8');
    chmodSync(file, 0o755);
    return file;
  };

  it('feeds the stdin text into wf and reports exit 0 as steered', async () => {
    const out = join(dir, 'stdin.txt');
    const bin = script('wf-ok', 'cat > "' + out + '"\nexit 0');
    const text = '第一行\n第二行 保留空格 ';
    const result = await runWfSteer({ binary: bin, card: 'lody-1201-11', text });

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(text);
  });

  it('reports exit code 3 as cannot steer', async () => {
    const bin = script('wf-busy', 'cat > /dev/null\nexit 3');
    const result = await runWfSteer({ binary: bin, card: 'lody-1201-11', text: '插一句' });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
  });
});
