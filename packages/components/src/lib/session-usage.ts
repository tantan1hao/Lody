import {
  CODEX_SPARK_LIMIT_ID,
  hasExplicitExtendedContextMarker,
  normalizePersistedRateLimit,
  parseRateLimitEntryKey,
  resolveAgentBrandId,
  resolveModelContextWindow,
  type AgentConfigCliType,
  type AgentConfigMeta,
  type MachineViewMeta,
  type SessionContextWindowUsage,
} from '@lody/shared';
import { clamp } from './clamp';

export const FIVE_HOUR_WINDOW_SECONDS = 5 * 60 * 60;
export const SEVEN_DAY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export type MachineRateLimits = MachineViewMeta['raceLimits'];
export type MachineRateLimitUsage = MachineRateLimits[string];

export type AgentRateLimitEntry = {
  key: string;
  limits: MachineRateLimitUsage;
  cliType: string;
  limitId: string | null;
};

export type ContextWindowUsageData = {
  usedTokens: number;
  remainingTokens: number;
  contextWindow: number;
  usedPercentage: number;
  remainingPercentage: number;
};

export type AgentRateLimitWindow = {
  label?: string;
  usedPercent: number;
  remainingPercent: number;
  windowDurationSeconds: number | null;
  resetsAtEpochSeconds: number | null;
};

const clampPercentage = (value: number): number => clamp(value, [0, 100]);

export function normalizeRateLimitUsedPercent(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return clampPercentage(value);
}

export function getRateLimitRemainingPercent(value: number | null | undefined): number | null {
  const usedPercent = normalizeRateLimitUsedPercent(value);
  return usedPercent == null ? null : clampPercentage(100 - usedPercent);
}

export function getAgentRateLimitWindows(limits: MachineRateLimitUsage): AgentRateLimitWindow[] {
  return limits.windows.flatMap((window) => {
    const usedPercent = normalizeRateLimitUsedPercent(window.usedPercent);
    if (usedPercent === null) return [];
    const label =
      typeof (window as { label?: unknown }).label === "string" && ((window as { label?: string }).label ?? "").trim().length > 0
        ? ((window as { label?: string }).label ?? "").trim()
        : undefined;
    return [
      {
        ...(label ? { label } : {}),
        usedPercent,
        remainingPercent: clampPercentage(100 - usedPercent),
        windowDurationSeconds:
          window.windowDurationSeconds != null && Number.isFinite(window.windowDurationSeconds)
            ? window.windowDurationSeconds
            : null,
        resetsAtEpochSeconds: window.resetsAtEpochSeconds,
      },
    ];
  });
}

export function formatRateLimitWindowShortLabel(
  windowDurationSeconds: number | null,
  label?: string | null
): string {
  const trimmedLabel = label?.trim();
  if (windowDurationSeconds == null || !Number.isFinite(windowDurationSeconds)) {
    return trimmedLabel || 'Usage';
  }
  let base: string;
  if (windowDurationSeconds % (24 * 60 * 60) === 0) {
    base = `${windowDurationSeconds / (24 * 60 * 60)}d`;
  } else if (windowDurationSeconds % (60 * 60) === 0) {
    base = `${windowDurationSeconds / (60 * 60)}h`;
  } else {
    base = `${windowDurationSeconds / 60}m`;
  }
  return trimmedLabel ? `${base} · ${trimmedLabel}` : base;
}

export function resolveDisplayedContextWindowUsage({
  usage,
  agentType,
  modelId,
  modelLabel,
}: {
  usage?: SessionContextWindowUsage | null;
  agentType: string;
  modelId?: string | null;
  modelLabel?: string | null;
}): SessionContextWindowUsage | null {
  const inferred = resolveModelContextWindow({ agentType, modelId, modelLabel });
  const persisted =
    usage && Number.isFinite(usage.size) && usage.size > 0
      ? {
          size: usage.size,
          used: Number.isFinite(usage.used) ? Math.max(0, usage.used) : 0,
          ...(usage.modelId ? { modelId: usage.modelId } : {}),
        }
      : null;
  const currentModelId = modelId?.trim() || null;
  const usageModelId = persisted?.modelId?.trim() || null;
  const modelChanged = Boolean(currentModelId && usageModelId && currentModelId !== usageModelId);
  if (modelChanged && inferred) {
    return {
      size: inferred,
      used: persisted?.used ?? 0,
      ...(currentModelId ? { modelId: currentModelId } : {}),
    };
  }
  if (
    persisted &&
    inferred &&
    inferred !== persisted.size &&
    !usageModelId &&
    hasExplicitExtendedContextMarker(modelId, modelLabel)
  ) {
    return { size: inferred, used: persisted.used, ...(currentModelId ? { modelId: currentModelId } : {}) };
  }
  if (persisted) return persisted;
  if (inferred) {
    return { size: inferred, used: 0, ...(currentModelId ? { modelId: currentModelId } : {}) };
  }
  return null;
}

export function getContextWindowUsageData(
  usage: SessionContextWindowUsage | null | undefined
): ContextWindowUsageData | null {
  if (!usage || !Number.isFinite(usage.size) || usage.size <= 0) return null;

  const contextWindow = usage.size;
  const usedTokens = Number.isFinite(usage.used) ? Math.max(0, usage.used) : 0;
  const remainingTokens = Math.max(0, contextWindow - usedTokens);
  const usedPercentage = clampPercentage((usedTokens / contextWindow) * 100);

  return {
    usedTokens,
    remainingTokens,
    contextWindow,
    usedPercentage,
    remainingPercentage: clampPercentage(100 - usedPercentage),
  };
}

export function canShowSubscriptionRateLimits({
  cliType,
  agentType,
  config,
}: {
  cliType: AgentConfigCliType;
  agentType: string;
  config?: Pick<AgentConfigMeta, 'brandId' | 'env'> | null;
}): boolean {
  // Custom endpoints and third-party brands (DeepSeek / MiniMax / …) do not
  // own the subscription Lody would be showing. Official builtins, registry
  // agents, and env-authenticated official accounts can all surface quota
  // when the machine has windows for that agentType.
  if (cliType === 'custom') return false;
  if (!config) return true;
  if (agentType === 'claude' && config.env.ANTHROPIC_BASE_URL?.trim()) return false;
  if (agentType === 'codex' && config.env.OPENAI_BASE_URL?.trim()) return false;
  return !resolveAgentBrandId({ brandId: config.brandId, env: config.env });
}

const normalizeModelName = (value: string | null | undefined): string =>
  value?.toLowerCase().replace(/[^a-z0-9]+/g, '') ?? '';

const modelNamesMatch = (left: string, right: string): boolean => {
  if (!left || !right) return false;
  return (
    left === right ||
    (left.length >= 4 && right.includes(left)) ||
    (right.length >= 4 && left.includes(right))
  );
};

export function getAgentRateLimitEntries(
  rateLimits: MachineRateLimits | null | undefined,
  agentType: string
): AgentRateLimitEntry[] {
  return Object.entries(rateLimits ?? {})
    .flatMap(([key, value]) => {
      const parsed = parseRateLimitEntryKey(key);
      const limits = normalizePersistedRateLimit(parsed.cliType, parsed.limitId, value);
      return limits ? [{ key, limits, cliType: parsed.cliType, limitId: parsed.limitId }] : [];
    })
    .filter((entry) => entry.cliType === agentType);
}

export function resolveAgentRateLimitForModel({
  rateLimits,
  agentType,
  modelId,
}: {
  rateLimits: MachineRateLimits | null | undefined;
  agentType: string;
  modelId: string | null | undefined;
}): AgentRateLimitEntry | null {
  const entries = getAgentRateLimitEntries(rateLimits, agentType);
  if (entries.length === 0) return null;

  const normalizedModelId = normalizeModelName(modelId);
  if (normalizedModelId) {
    const namedMatch = entries
      .map((entry) => ({ entry, name: normalizeModelName(entry.limits.limitName) }))
      .filter(({ name }) => modelNamesMatch(normalizedModelId, name))
      .sort((left, right) => right.name.length - left.name.length)[0]?.entry;
    if (namedMatch) return namedMatch;

    const exactLimitIdMatch = entries.find(
      (entry) => normalizeModelName(entry.limitId) === normalizedModelId
    );
    if (exactLimitIdMatch) return exactLimitIdMatch;

    const wantsCodexSpark = agentType === 'codex' && normalizedModelId.includes('spark');
    if (wantsCodexSpark) {
      return (
        entries.find(
          (entry) =>
            entry.limitId === CODEX_SPARK_LIMIT_ID ||
            normalizeModelName(entry.limits.limitName).includes('spark')
        ) ?? null
      );
    }
  }

  const genericEntry = entries.find(
    (entry) => entry.limitId === null || entry.limitId === agentType
  );
  if (genericEntry) return genericEntry;

  // With no selected model, a single provider-reported tier is still useful.
  // Once a model is selected, avoid showing a model-specific tier that did not
  // match it (for example, Spark quota beside a standard Codex model).
  return normalizedModelId ? null : (entries[0] ?? null);
}
