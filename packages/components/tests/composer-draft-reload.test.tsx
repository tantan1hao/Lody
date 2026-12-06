// @vitest-environment jsdom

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
    ChatComposer: (props: {
      promptRef?: React.Ref<HTMLTextAreaElement>;
      promptValue: string;
      onPromptChange: (value: string) => void;
      primaryAction?: React.ReactNode;
      footerSelector?: React.ReactNode;
    }) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement('textarea', {
          ref: props.promptRef,
          value: props.promptValue,
          onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
            props.onPromptChange(event.target.value),
        }),
        props.primaryAction,
        props.footerSelector
      ),
  };
});

vi.mock('../src/components/sessions/desktop-run-config-menu', async () => {
  const React = await import('react');
  return {
    DesktopPermissionModeButton: () =>
      React.createElement('div', { 'data-testid': 'desktop-permission-mode-button' }),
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
  useCodeCollabSessionFileProvider: () => ({
    status: 'idle',
    provider: null,
    message: null,
  }),
}));

import {
  SessionChatInputArea,
  clearSessionChatInputDrafts,
  getSessionChatInputTextDraft,
} from '../src/components/sessions/session-chat-input-area';
import { TestCloudPlatformProvider } from './test-platform';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const typeIntoComposer = async (textarea: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const draftStorage = () => localStorage.getItem('lody-session-chat-drafts');

describe('composer draft reload', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  const renderComposer = async (sessionId: string) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(TestCloudPlatformProvider, null, createElement(SessionChatInputArea, {
          session: {
            id: sessionId,
            userId: 'user-1',
            machineId: 'machine-1',
            cliType: 'builtin',
            agentType: 'codex',
            status: { type: 'idle' },
            isArchived: false,
            createdAt: '2026-12-07T00:00:00.000Z',
          } as SessionMeta,
          sessionLocalProjectRootPath: null,
          isMachineRemoved: false,
          isAgentBusy: false,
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
        }))
      );
    });
    return container.querySelector('textarea') as HTMLTextAreaElement;
  };

  beforeEach(async () => {
    await initI18n('en');
    localStorage.clear();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    localStorage.clear();
  });

  it('persists typed text so a fresh page load restores it into the composer', async () => {
    const textarea = await renderComposer('session-draft-persist');
    await typeIntoComposer(textarea, 'typed but not sent');
    expect(getSessionChatInputTextDraft('session-draft-persist' as never)).toBe(
      'typed but not sent'
    );
    expect(draftStorage()).toContain('typed but not sent');

    clearSessionChatInputDrafts('session-draft-persist' as never);
    localStorage.setItem(
      'lody-session-chat-drafts',
      JSON.stringify({ 'session-draft-reload': 'typed but not sent' })
    );
    const reloaded = await renderComposer('session-draft-reload');
    expect(reloaded.value).toBe('typed but not sent');
  });

  it('clears the persisted draft with the rest of the session draft', async () => {
    const textarea = await renderComposer('session-draft-clear');
    await typeIntoComposer(textarea, 'draft that was sent');
    expect(draftStorage()).toContain('draft that was sent');

    clearSessionChatInputDrafts('session-draft-clear' as never);
    expect(getSessionChatInputTextDraft('session-draft-clear' as never)).toBe('');
    expect(draftStorage()).not.toContain('draft that was sent');
    expect(draftStorage() ?? '{}').not.toContain('session-draft-clear');
  });

  it('does not restore a draft for a different session', async () => {
    localStorage.setItem(
      'lody-session-chat-drafts',
      JSON.stringify({ 'session-draft-other': 'other session draft' })
    );
    const textarea = await renderComposer('session-draft-untouched');
    expect(textarea.value).toBe('');
  });
});
