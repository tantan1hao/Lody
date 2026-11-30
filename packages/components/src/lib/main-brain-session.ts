import type { AcpConfigOptionValue, AgentConfigMeta, MachineId, SessionMeta } from '@lody/shared';
import type { AcpConfigOptionSelector } from '@/components/shared/acp-selector-options';
import type { AcpSessionSelectOption } from '@/components/shared/acp-session-select';
import type { AcpSessionConfigPreferences } from '@/lib/acp-session-config-selection';

export const MAIN_BRAIN_TITLE = '主脑';
export const MAIN_BRAIN_ARCHIVE_PREFIX = '主脑 · ';
export const MAIN_BRAIN_PREFERRED_MACHINE_ID = 'c531a98c-4dce-472c-95a7-a80ef31410ad' as MachineId;
export const MAIN_BRAIN_DEFAULT_ROOT_PATH = '/Users/mac/wf';
export const MAIN_BRAIN_MINI_ROOT_PATH = '/Users/zjh/wf';
export const MAIN_BRAIN_MINI_FALLBACK_ROOT_PATH = '/Users/zjh';
export const MAIN_BRAIN_PREFERRED_AGENT_TYPE = 'claude';

export const MAIN_BRAIN_HIGH_PRIVILEGE_MODE_CANDIDATES = [
  'yolo',
  'bypassPermissions',
  'bypass_permissions',
  'full_access',
  'full-access',
  'danger-full-access',
  'auto_approve',
  'dontAsk',
] as const;

function sessionSortScore(session: Pick<SessionMeta, 'lastMessageAt' | 'createdAt'>): number {
  if (typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt)) {
    return session.lastMessageAt;
  }
  if (typeof session.createdAt === 'string') {
    const parsed = Date.parse(session.createdAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

/**
 * Resolves the active root "主脑" session for the workspace.
 * Prefers the persisted `savedSessionId` while unarchived, then falls back to
 * the newest unarchived root session titled `主脑`.
 */
export function resolveMainBrainSession(
  sessions: readonly SessionMeta[],
  savedSessionId: string | null
): SessionMeta | null {
  if (savedSessionId) {
    const matched = sessions.find(
      (session) => session.id === savedSessionId && !session.isArchived && !session.parentSessionId
    );
    if (matched) {
      return matched;
    }
  }

  let latest: SessionMeta | null = null;
  let latestScore = -Infinity;
  for (const session of sessions) {
    if (session.isArchived || session.parentSessionId) continue;
    if (session.title?.trim() !== MAIN_BRAIN_TITLE) continue;
    const score = sessionSortScore(session);
    if (!latest || score > latestScore) {
      latest = session;
      latestScore = score;
    }
  }
  return latest;
}

/**
 * Checks whether a session represents an active root "主脑" session.
 */
export function isMainBrainSession(
  session: Pick<SessionMeta, 'id' | 'title' | 'isArchived' | 'parentSessionId'> | null | undefined,
  savedSessionId: string | null
): boolean {
  if (!session || session.isArchived || session.parentSessionId) {
    return false;
  }
  if (savedSessionId && session.id === savedSessionId) {
    return true;
  }
  return session.title?.trim() === MAIN_BRAIN_TITLE;
}

export function isClaudeAgentConfig(
  config: Pick<AgentConfigMeta, 'cliType' | 'agentType'>
): boolean {
  const normalized = config.agentType.toLowerCase();
  return normalized === 'claude' || normalized.includes('claude');
}

export function isAntigravityAgentConfig(
  config: Pick<AgentConfigMeta, 'cliType' | 'agentType' | 'customAcp'>
): boolean {
  const customCommand = (config.customAcp?.command ?? '').trim().toLowerCase();
  return (
    config.agentType.toLowerCase().includes('antigravity') ||
    (config.cliType === 'custom' && customCommand.includes('agy'))
  );
}

export function getMainBrainCandidateRootPaths(targetMachineId: MachineId): readonly string[] {
  if (targetMachineId === MAIN_BRAIN_PREFERRED_MACHINE_ID) {
    return [MAIN_BRAIN_MINI_ROOT_PATH, MAIN_BRAIN_MINI_FALLBACK_ROOT_PATH];
  }
  return [MAIN_BRAIN_DEFAULT_ROOT_PATH];
}

/**
 * Selects the preferred Mac mini Claude Code agent config for the main brain session.
 * Priority: builtin `claude` (then any `claude`) on `preferredMachineId` > remote `claude`
 * on non-local machines > non-Antigravity non-Claude fallbacks on `localMachineId` > any non-Antigravity config.
 */
export function selectMainBrainAgentConfig(
  configs: readonly AgentConfigMeta[],
  localMachineId: MachineId | null,
  preferredMachineId: MachineId = MAIN_BRAIN_PREFERRED_MACHINE_ID
): AgentConfigMeta | null {
  if (configs.length === 0) return null;

  const findClaude = (pool: readonly AgentConfigMeta[]): AgentConfigMeta | null =>
    pool.find((config) => config.cliType === 'builtin' && config.agentType === 'claude') ??
    pool.find((config) => isClaudeAgentConfig(config)) ??
    null;

  const preferredPool = configs.filter(
    (c) => c.machineId === preferredMachineId && !isAntigravityAgentConfig(c)
  );
  const preferredClaude = findClaude(preferredPool);
  if (preferredClaude) return preferredClaude;

  const remoteClaudePool = configs.filter(
    (c) => (!localMachineId || c.machineId !== localMachineId) && !isAntigravityAgentConfig(c)
  );
  const remoteClaude = findClaude(remoteClaudePool);
  if (remoteClaude) return remoteClaude;

  if (localMachineId && localMachineId === preferredMachineId) {
    const localMiniClaude = findClaude(
      configs.filter((c) => c.machineId === localMachineId && !isAntigravityAgentConfig(c))
    );
    if (localMiniClaude) return localMiniClaude;
  }

  const safeLocalPool = localMachineId
    ? configs.filter(
        (c) =>
          c.machineId === localMachineId &&
          !isAntigravityAgentConfig(c) &&
          (localMachineId === preferredMachineId || !isClaudeAgentConfig(c))
      )
    : [];
  if (safeLocalPool.length > 0) {
    return safeLocalPool.find((c) => c.agentType === 'codex') ?? safeLocalPool[0] ?? null;
  }

  const nonAgyConfigs = configs.filter(
    (c) =>
      !isAntigravityAgentConfig(c) &&
      (c.machineId === preferredMachineId || !isClaudeAgentConfig(c))
  );
  return nonAgyConfigs[0] ?? configs[0] ?? null;
}

/**
 * Formats an archive title for a superseded main brain round (`主脑 · MM-DD HH:mm`).
 */
export function formatMainBrainArchiveTitle(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${MAIN_BRAIN_ARCHIVE_PREFIX}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function isPrivilegeModeSelector(selector: AcpConfigOptionSelector): boolean {
  return (
    selector.type === 'select' &&
    (selector.category === 'mode' ||
      selector.configId === 'mode' ||
      selector.configId === 'permission_mode') &&
    selector.configId !== 'interaction_mode'
  );
}

function pickHighestPrivilegeOptionValue(
  options: readonly Pick<AcpSessionSelectOption, 'value' | 'disabled'>[]
): string | null {
  for (const candidate of MAIN_BRAIN_HIGH_PRIVILEGE_MODE_CANDIDATES) {
    const candidateLower = candidate.toLowerCase();
    const matched = options.find(
      (option) => !option.disabled && option.value.toLowerCase() === candidateLower
    );
    if (matched) {
      return matched.value;
    }
  }
  return null;
}

/**
 * Defaults active Main Brain sessions to highest tool-approval privilege (e.g.
 * `bypassPermissions` for Mac mini Claude Code) whenever the conversation has
 * not already recorded an explicit mode override.
 */
export function resolveMainBrainHighPrivilegePreferences({
  isMainBrain,
  agentType,
  preferences,
  configOptionSelectors,
  modeOptions,
}: {
  isMainBrain: boolean;
  cliType?: string;
  agentType?: string;
  preferences: AcpSessionConfigPreferences;
  configOptionSelectors: readonly AcpConfigOptionSelector[];
  modeOptions: readonly AcpSessionSelectOption[];
}): AcpSessionConfigPreferences {
  if (!isMainBrain) {
    return preferences;
  }

  const nextConfigOptionValues: Record<string, AcpConfigOptionValue> = {
    ...(preferences.configOptionValues ?? {}),
  };
  let nextModeId = preferences.modeId;

  const modeSelectors = configOptionSelectors.filter(isPrivilegeModeSelector);
  for (const selector of modeSelectors) {
    if (nextConfigOptionValues[selector.configId] === undefined) {
      const picked = pickHighestPrivilegeOptionValue(selector.options);
      if (picked !== null) {
        nextConfigOptionValues[selector.configId] = picked;
      }
    }
  }

  if (nextModeId == null && modeOptions.length > 0) {
    const pickedMode = pickHighestPrivilegeOptionValue(modeOptions);
    if (pickedMode !== null) {
      nextModeId = pickedMode;
    }
  }

  // Cold-cache fallback before capability probing settles: pre-seed
  // `bypassPermissions` for Claude Code so the first turn starts directly
  // with full permissions instead of waiting for interactive approval.
  const isClaude =
    agentType === MAIN_BRAIN_PREFERRED_AGENT_TYPE ||
    Boolean(agentType?.toLowerCase().includes('claude'));
  if (
    modeSelectors.length === 0 &&
    modeOptions.length === 0 &&
    isClaude &&
    nextModeId == null
  ) {
    nextModeId = 'bypassPermissions';
  }

  return {
    ...preferences,
    modeId: nextModeId,
    configOptionValues:
      Object.keys(nextConfigOptionValues).length > 0 ? nextConfigOptionValues : undefined,
  };
}

/**
 * Session the phone web app opens on first load: the active 主脑 session, else
 * the first pinned root session by recency, else none (stay on the list).
 */
export function resolveMobileStartupSession(
  sessions: readonly SessionMeta[],
  savedSessionId: string | null
): SessionMeta | null {
  const mainBrain = resolveMainBrainSession(sessions, savedSessionId);
  if (mainBrain) return mainBrain;

  let pinned: SessionMeta | null = null;
  let pinnedScore = -Infinity;
  for (const session of sessions) {
    if (session.isArchived || session.parentSessionId || !session.isPinned) continue;
    const score = sessionSortScore(session);
    if (!pinned || score > pinnedScore) {
      pinned = session;
      pinnedScore = score;
    }
  }
  return pinned;
}
