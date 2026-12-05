// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
    ChatComposer: (props: { primaryAction?: React.ReactNode }) =>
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
  useSessionAgentRole: () => ({
    items: [],
    selectedRoleId: null,
    onSelect: () => undefined,
  }),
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
  useCodeCollabSessionFileProvider: () => ({
    status: 'idle',
    provider: null,
    message: null,
  }),
}));

import { SessionChatInputArea } from '../src/components/sessions/session-chat-input-area';
import { TestCloudPlatformProvider } from './test-platform';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const interfacePath = join(
  dirname(fileURLToPath(import.meta.url)),
  '../src/components/sessions/session-chat-interface.tsx'
);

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

describe('wf session intervene', () => {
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

  it('hides the queue/guide switch and labels the send button 插话给工人 on a running card', async () => {
    await renderComposer(session({ wf: { card: 'lody-1201-02', status: 'running' } }));
    expect(container?.querySelector('[role="radiogroup"]')).toBeNull();
    const send = container?.querySelector('button[aria-label="插话给工人"]');
    expect(send?.textContent).toContain('插话给工人');
    expect(container?.textContent).not.toContain('停下按我的话改');
  });

  it('labels the send button 交给实施卡续跑 once the card has finished', async () => {
    await renderComposer(session({ wf: { card: 'lody-1201-02', kind: '实施', status: 'pass' } }));
    expect(container?.querySelector('button[aria-label="交给实施卡续跑"]')).not.toBeNull();
    await renderComposer(
      session({ wf: { card: 'lody-1201-02-rv', kind: '验收', of: 'lody-1201-02', status: 'review_fail' } })
    );
    expect(container?.querySelector('button[aria-label="交给实施卡 lody-1201-02 续跑"]')).not.toBeNull();
  });

  it('keeps the queue/guide switch on a session wf does not own', async () => {
    await renderComposer(session());
    expect(container?.querySelector('[role="radiogroup"]')).not.toBeNull();
    expect(container?.querySelector('button[aria-label="插话给工人"]')).toBeNull();
  });

  it('sends wf card chat through the single route builder, not a hard-coded stop-and-redirect', () => {
    const source = readFileSync(interfacePath, 'utf8');
    expect(source).toContain('buildWfChatSend(wfManaged, normalized)');
    expect(source).not.toMatch(/action:\s*'redirect'/);
  });

  it('does not call sessionControl.wfTakeover from source or the loaded chat module', async () => {
    const source = readFileSync(interfacePath, 'utf8');
    expect(source).not.toContain('wfTakeover');
    expect(source).not.toContain('sessionControl.wfTakeover');

    const invoke = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'ipc', {
      configurable: true,
      value: { invoke },
    });
    await import('../src/components/sessions/session-chat-interface');
    expect(invoke).not.toHaveBeenCalled();
    expect(String(invoke.mock.calls)).not.toContain('wfTakeover');
  });
});
