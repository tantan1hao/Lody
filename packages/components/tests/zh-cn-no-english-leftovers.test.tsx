// @vitest-environment jsdom

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ModeSelector } from '../src/components/chat/chat-landing-selectors';
import { LoroSidebar } from '../src/components/loro-sidebar';
import { SessionList } from '../src/components/session-list';
import { AppearanceSettingsView } from '../src/components/settings/appearance-setting';
import { FileAtMentionTextarea } from '../src/components/mentions/file-at-mention';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { CopyButton } from '../src/ui/copy-button';
import { initI18n } from '../src/i18n';

function noop() {}

function render(element: React.ReactElement) {
  return new DOMParser().parseFromString(renderToStaticMarkup(element), 'text/html');
}

describe.each([
  {
    language: 'zh_CN',
    search: '搜索会话',
    clear: '清除搜索',
    empty: '没有匹配的会话',
    hint: '试试会话标题、项目、设备或智能体名称。',
    collapse: '收起侧栏',
    mode: '模式',
    permission: '权限模式',
    copy: '复制',
    copied: '已复制',
    message: '消息',
    newSession: '新建会话',
    theme: '主题',
    light: '浅色',
  },
  {
    language: 'en',
    search: 'Search chats',
    clear: 'Clear search',
    empty: 'No matching chats',
    hint: 'Try a title, project, machine, or agent name.',
    collapse: 'Collapse sidebar',
    mode: 'Mode',
    permission: 'Permission mode',
    copy: 'Copy',
    copied: 'Copied',
    message: 'Message',
    newSession: 'New session',
    theme: 'Theme',
    light: 'Light',
  },
])('$language 界面文案', (labels) => {
  it('显示侧栏搜索占位、辅助名称、清除按钮和会话空状态', async () => {
    await initI18n(labels.language);
    const page = render(
      <ForceDesktopLayoutProvider>
        <LoroSidebar
          workspaceName="测试工作区"
          userEmail="fixture@example.test"
          workspaces={[]}
          currentWorkspaceId="test"
          repoSections={[]}
          chats={[]}
          searchQuery="找不到"
          searchEmpty
          onSearchQueryChange={noop}
          onRequestCollapse={noop}
        />
      </ForceDesktopLayoutProvider>
    );

    expect(page.querySelector('input')?.getAttribute('placeholder')).toBe(labels.search);
    expect(page.querySelector('input')?.getAttribute('aria-label')).toBe(labels.search);
    expect(page.querySelector(`button[aria-label="${labels.clear}"]`)).not.toBeNull();
    expect(page.querySelector(`button[aria-label="${labels.collapse}"]`)).not.toBeNull();
    expect(page.body.textContent).toContain(labels.empty);
    expect(page.body.textContent).toContain(labels.hint);
    if (labels.language === 'zh_CN') {
      expect(page.querySelector('[aria-label="Search chats"]')).toBeNull();
      expect(page.querySelector('[aria-label="Clear search"]')).toBeNull();
      expect(page.querySelector('[aria-label="Collapse sidebar"]')).toBeNull();
      expect(page.body.textContent).not.toContain('No matching chats');
      expect(page.body.textContent).not.toContain('Try a title, project, machine, or agent name.');
    }
  });

  it('移动抽屉的搜索占位和辅助名称跟随语言', async () => {
    await initI18n(labels.language);
    const page = render(
      <ForceMobileLayoutProvider force>
        <LoroSidebar
          workspaceName="测试工作区"
          userEmail="fixture@example.test"
          workspaces={[]}
          currentWorkspaceId="test"
          repoSections={[]}
          chats={[]}
          onSearchQueryChange={noop}
        />
      </ForceMobileLayoutProvider>
    );
    expect(page.querySelector('input')?.getAttribute('placeholder')).toBe(labels.search);
    expect(page.querySelector('input')?.getAttribute('aria-label')).toBe(labels.search);
  });

  it('会话列表的新增按钮跟随语言', async () => {
    await initI18n(labels.language);
    const page = render(
      <SessionList
        sessions={[
          {
            sessionId: 'fixture',
            title: '测试会话',
            repoFullName: 'example/fixture',
            latestMessageAt: new Date('2026-12-05T00:00:00Z'),
            addedLines: 0,
            deletedLines: 0,
            isWorking: false,
            hasUnreadMessages: false,
            isOffline: false,
            isWaitingPermission: false,
          },
        ]}
        repos={[{ repoFullName: 'example/fixture', collapsed: false }]}
        onNew={noop}
      />
    );
    expect(page.querySelector(`button[aria-label="${labels.newSession}"]`)).not.toBeNull();
    if (labels.language === 'zh_CN') {
      expect(page.querySelector('button[aria-label="New session"]')).toBeNull();
    }
  });

  it('显示会话输入区的模式和权限名称', async () => {
    await initI18n(labels.language);
    const page = render(
      <>
        <FileAtMentionTextarea value="" onValueChange={noop} />
        <ModeSelector
          value={null}
          options={[{ value: 'example', label: '测试模式' }]}
          onChange={noop}
          tone="light"
        />
      </>
    );

    expect(page.querySelector('label')?.textContent).toBe(labels.message);
    expect(
      page.querySelector(`button[aria-label="${labels.permission}"]`)?.textContent ?? ''
    ).toContain(labels.mode);
    if (labels.language === 'zh_CN') {
      expect(page.querySelector('[aria-label="Permission mode"]')).toBeNull();
      expect(page.querySelector('label')?.textContent).not.toBe('Message');
      expect(page.body.textContent).not.toContain('Mode');
    }
  });

  it('显示设置页共用复制按钮的辅助名称', async () => {
    await initI18n(labels.language);
    const page = render(
      <>
        <AppearanceSettingsView
          theme="light"
          onThemePreview={noop}
          onThemeCommit={noop}
          onThemeCancel={noop}
          conversationFontSize={14}
          onConversationFontSizeChange={noop}
          isElectron={false}
          interfaceFontFamily=""
          onInterfaceFontFamilyChange={noop}
          terminalFontFamily=""
          onTerminalFontFamilyChange={noop}
          systemFontFamilies={[]}
          systemFontLoadState="loaded"
          onSystemFontMenuOpen={noop}
          terminalFontSize={13}
          onTerminalFontSizeChange={noop}
        />
        <CopyButton value="测试内容" />
      </>
    );

    expect(page.body.textContent).toContain(labels.theme);
    expect(page.body.textContent).toContain(labels.light);
    expect(page.querySelector(`[aria-label="${labels.copy}"]`)).not.toBeNull();
    expect(page.querySelector(`[aria-label="${labels.copied}"]`)).not.toBeNull();
    if (labels.language === 'zh_CN') {
      expect(page.querySelector('[aria-label="Copy"]')).toBeNull();
      expect(page.body.textContent).not.toContain('Copy');
    }
  });
});
