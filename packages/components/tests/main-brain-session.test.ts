import { createStore } from 'jotai';
import { getSessionRoomId } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import type {
  AgentConfigId,
  AgentConfigMeta,
  MachineId,
  SessionId,
  SessionMeta,
} from '@lody/shared';

import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { mainBrainSessionIdAtom } from '../src/atoms/sidebar-state';
import { resolvedMainBrainSessionAtom } from '../src/hooks/use-main-brain-session';
import { LOCAL_FULL_MAIN_BRAIN_ID } from '../src/lib/local-full-board';
import {
  MAIN_BRAIN_ARCHIVE_PREFIX,
  MAIN_BRAIN_DEFAULT_ROOT_PATH,
  MAIN_BRAIN_MINI_FALLBACK_ROOT_PATH,
  MAIN_BRAIN_MINI_ROOT_PATH,
  MAIN_BRAIN_PREFERRED_AGENT_TYPE,
  MAIN_BRAIN_PREFERRED_MACHINE_ID,
  MAIN_BRAIN_TITLE,
  formatMainBrainArchiveTitle,
  getMainBrainCandidateRootPaths,
  isMainBrainSession,
  resolveMainBrainHighPrivilegePreferences,
  resolveMainBrainSession,
  selectMainBrainAgentConfig,
} from '../src/lib/main-brain-session';

function makeSession(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'session-1' as SessionId,
    machineId: MAIN_BRAIN_PREFERRED_MACHINE_ID,
    createdAt: '2026-11-26T01:00:00.000Z',
    userId: 'user-1',
    cliType: 'builtin',
    agentType: MAIN_BRAIN_PREFERRED_AGENT_TYPE,
    ...overrides,
  };
}

function makeAgentConfig(overrides: Partial<AgentConfigMeta> = {}): AgentConfigMeta {
  return {
    id: 'cfg-1' as AgentConfigId,
    machineId: 'machine-local' as MachineId,
    name: 'Agent Config',
    description: undefined,
    cliType: 'builtin',
    agentType: 'codex',
    env: {},
    ...overrides,
  };
}

describe('main-brain-session helpers', () => {
  it('switches to a real main brain when metadata arrives after the board preview', () => {
    const store = createStore();
    const preview = makeSession({
      id: LOCAL_FULL_MAIN_BRAIN_ID,
      title: MAIN_BRAIN_TITLE,
      lastMessageAt: 999,
    });
    const real = makeSession({ title: MAIN_BRAIN_TITLE, lastMessageAt: 100 });
    const previewRoom = getSessionRoomId(preview.id);
    store.set(sessionMetaCacheAtom, { [previewRoom]: preview });
    store.set(mainBrainSessionIdAtom, preview.id);
    expect(store.get(resolvedMainBrainSessionAtom)?.id).toBe(preview.id);
    store.set(sessionMetaCacheAtom, { [previewRoom]: preview, [getSessionRoomId(real.id)]: real });
    expect(store.get(resolvedMainBrainSessionAtom)?.id).toBe(real.id);
  });

  it('prefers unarchived root savedSessionId when resolving main brain session', () => {
    const saved = makeSession({
      id: 'saved-id' as SessionId,
      title: 'Custom Title',
      lastMessageAt: 100,
    });
    const newerNamed = makeSession({
      id: 'named-new' as SessionId,
      title: MAIN_BRAIN_TITLE,
      lastMessageAt: 999,
    });
    expect(resolveMainBrainSession([newerNamed, saved], 'saved-id')?.id).toBe('saved-id');
  });

  it('falls back to newest unarchived root session titled 主脑 when saved id is archived or missing', () => {
    const archivedSaved = makeSession({
      id: 'archived-saved' as SessionId,
      title: MAIN_BRAIN_TITLE,
      isArchived: true,
      lastMessageAt: 5000,
    });
    const childTab = makeSession({
      id: 'child-tab' as SessionId,
      parentSessionId: 'parent-1' as SessionId,
      title: MAIN_BRAIN_TITLE,
      lastMessageAt: 6000,
    });
    const olderActive = makeSession({
      id: 'old-active' as SessionId,
      title: MAIN_BRAIN_TITLE,
      lastMessageAt: 200,
    });
    const newestActive = makeSession({
      id: 'new-active' as SessionId,
      title: MAIN_BRAIN_TITLE,
      lastMessageAt: 300,
    });

    expect(
      resolveMainBrainSession(
        [archivedSaved, childTab, olderActive, newestActive],
        'archived-saved'
      )?.id
    ).toBe('new-active');
    expect(resolveMainBrainSession([archivedSaved, childTab], 'archived-saved')).toBeNull();
  });

  it('identifies active root main brain sessions cleanly', () => {
    expect(
      isMainBrainSession(makeSession({ id: 's-1' as SessionId, title: '随便改的名' }), 's-1')
    ).toBe(true);
    expect(isMainBrainSession(makeSession({ id: 's-2' as SessionId, title: ' 主脑 ' }), null)).toBe(
      true
    );
    expect(
      isMainBrainSession(
        makeSession({ id: 's-1' as SessionId, title: MAIN_BRAIN_TITLE, isArchived: true }),
        's-1'
      )
    ).toBe(false);
    expect(
      isMainBrainSession(
        makeSession({
          id: 's-1' as SessionId,
          title: MAIN_BRAIN_TITLE,
          parentSessionId: 'root-1' as SessionId,
        }),
        's-1'
      )
    ).toBe(false);
  });

  it('prefers Mac mini Claude Code over macpro local Claude, Codex, and Antigravity', () => {
    const macproMachine = '0a3b3543-8766-4f37-85c4-c22ab9d90df4' as MachineId;
    const miniMachine = MAIN_BRAIN_PREFERRED_MACHINE_ID;

    const macproAgy = makeAgentConfig({
      id: 'macpro-agy' as AgentConfigId,
      machineId: macproMachine,
      cliType: 'registry',
      agentType: 'antigravity-acp',
    });
    const macproClaude = makeAgentConfig({
      id: 'macpro-claude' as AgentConfigId,
      machineId: macproMachine,
      cliType: 'builtin',
      agentType: 'claude',
    });
    const macproCodex = makeAgentConfig({
      id: 'macpro-codex' as AgentConfigId,
      machineId: macproMachine,
      cliType: 'builtin',
      agentType: 'codex',
    });
    const miniCodex = makeAgentConfig({
      id: 'mini-codex' as AgentConfigId,
      machineId: miniMachine,
      cliType: 'builtin',
      agentType: 'codex',
    });
    const miniClaude = makeAgentConfig({
      id: 'mini-claude' as AgentConfigId,
      machineId: miniMachine,
      cliType: 'builtin',
      agentType: 'claude',
    });

    expect(
      selectMainBrainAgentConfig(
        [macproAgy, macproClaude, macproCodex, miniCodex, miniClaude],
        macproMachine
      )?.id
    ).toBe('mini-claude');

    // Without Mac mini Claude, fall back to safe local non-Claude non-Antigravity agent on macpro
    expect(
      selectMainBrainAgentConfig([macproAgy, macproClaude, macproCodex], macproMachine)?.id
    ).toBe('macpro-codex');

    // When running locally on Mac mini itself, still select Mac mini Claude
    expect(selectMainBrainAgentConfig([miniCodex, miniClaude], miniMachine)?.id).toBe(
      'mini-claude'
    );

    expect(selectMainBrainAgentConfig([], macproMachine)).toBeNull();
  });

  it('returns Mac mini and default candidate root paths by target machine', () => {
    expect(getMainBrainCandidateRootPaths(MAIN_BRAIN_PREFERRED_MACHINE_ID)).toEqual([
      MAIN_BRAIN_MINI_ROOT_PATH,
      MAIN_BRAIN_MINI_FALLBACK_ROOT_PATH,
    ]);
    expect(
      getMainBrainCandidateRootPaths('0a3b3543-8766-4f37-85c4-c22ab9d90df4' as MachineId)
    ).toEqual([MAIN_BRAIN_DEFAULT_ROOT_PATH]);
  });

  it('formats archive titles with zero-padded date and time', () => {
    const sample = new Date(2026, 10, 26, 8, 5); // 2026-11-26 08:05 local time
    expect(formatMainBrainArchiveTitle(sample)).toBe(`${MAIN_BRAIN_ARCHIVE_PREFIX}11-26 08:05`);
  });

  it('passes through preferences untouched for non-main-brain sessions', () => {
    const prefs = { modeId: null, modelId: 'claude-opus-4-5', configOptionValues: {} };
    const result = resolveMainBrainHighPrivilegePreferences({
      isMainBrain: false,
      cliType: 'builtin',
      agentType: 'claude',
      preferences: prefs,
      configOptionSelectors: [],
      modeOptions: [
        { value: 'default', label: 'Default' },
        { value: 'bypassPermissions', label: 'Bypass Permissions' },
      ],
    });
    expect(result).toBe(prefs);
  });

  it('pre-seeds modeId=bypassPermissions for Claude on cold cache before capability probing resolves', () => {
    const result = resolveMainBrainHighPrivilegePreferences({
      isMainBrain: true,
      cliType: 'builtin',
      agentType: 'claude',
      preferences: { modeId: null, modelId: null },
      configOptionSelectors: [],
      modeOptions: [],
    });
    expect(result.modeId).toBe('bypassPermissions');
    expect(result.configOptionValues).toBeUndefined();
  });

  it('preserves explicit historical mode preferences on main brain sessions', () => {
    const result = resolveMainBrainHighPrivilegePreferences({
      isMainBrain: true,
      cliType: 'builtin',
      agentType: 'claude',
      preferences: {
        modeId: 'acceptEdits',
        modelId: 'claude-opus-4-5',
      },
      configOptionSelectors: [],
      modeOptions: [
        { value: 'default', label: 'Default' },
        { value: 'acceptEdits', label: 'Accept Edits' },
        { value: 'bypassPermissions', label: 'Bypass Permissions' },
      ],
    });
    expect(result.modeId).toBe('acceptEdits');
  });

  it('defaults fallback builtin modeOptions to bypassPermissions on main brain sessions', () => {
    const result = resolveMainBrainHighPrivilegePreferences({
      isMainBrain: true,
      cliType: 'builtin',
      agentType: 'claude',
      preferences: { modeId: null, modelId: null },
      configOptionSelectors: [],
      modeOptions: [
        { value: 'default', label: 'Default' },
        { value: 'acceptEdits', label: 'Accept Edits' },
        { value: 'bypassPermissions', label: 'Bypass Permissions' },
      ],
    });
    expect(result.modeId).toBe('bypassPermissions');
    expect(result.configOptionValues).toBeUndefined();
  });
});
