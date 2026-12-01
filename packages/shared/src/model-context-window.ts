/** Claude's default context lane when the picker does not mark 1M. */
export const CLAUDE_DEFAULT_CONTEXT_WINDOW = 200_000;

/** Claude extended-context lane advertised as `1m` / `[1m]`. */
export const CLAUDE_EXTENDED_CONTEXT_WINDOW = 1_000_000;

/** Gemini 3 Flash/Pro family window when Antigravity omits an explicit size. */
export const GEMINI_DEFAULT_CONTEXT_WINDOW = 1_048_576;

export function isAntigravityAgentType(agentType: string | null | undefined): boolean {
  return agentType === 'antigravity-acp' || agentType === 'antigravity';
}

export function hasExplicitExtendedContextMarker(
  ...texts: Array<string | null | undefined>
): boolean {
  return texts.some((text) => text != null && (/\b1m\b/i.test(text) || /\[1m\]/i.test(text)));
}

export function resolveModelContextWindow(input: {
  agentType?: string | null;
  modelId?: string | null;
  modelLabel?: string | null;
}): number | null {
  const agentType = input.agentType?.trim().toLowerCase() ?? '';
  const modelId = input.modelId?.trim() ?? '';
  const modelLabel = input.modelLabel?.trim() ?? '';

  if (hasExplicitExtendedContextMarker(modelId, modelLabel)) {
    return CLAUDE_EXTENDED_CONTEXT_WINDOW;
  }

  if (isAntigravityAgentType(agentType) || /gemini/i.test(modelId) || /gemini/i.test(modelLabel)) {
    return GEMINI_DEFAULT_CONTEXT_WINDOW;
  }

  if (agentType === 'claude' || /claude/i.test(modelId) || /^(sonnet|opus|haiku)$/i.test(modelId)) {
    return CLAUDE_DEFAULT_CONTEXT_WINDOW;
  }

  return null;
}

export type LocalSessionContextUsage = {
  size: number;
  used: number;
  modelId?: string;
};

export type LocalSessionUsageModel = {
  agentType?: string | null;
  modelId?: string | null;
  modelLabel?: string | null;
};

const USAGE_UPDATE_MARKER = '"usageUpdate"';
const LOCAL_USED_KEYS = [
  'used',
  'usedTokens',
  'tokensUsed',
  'inputTokens',
  'totalTokenCount',
  'promptTokenCount',
] as const;
const LOCAL_SIZE_KEYS = [
  'size',
  'maxTokens',
  'contextWindow',
  'windowSize',
  'totalTokens',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function firstFiniteNumber(value: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const parsed = asFiniteNumber(value[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function readUsedSize(
  value: unknown,
  fallbackSize?: number
): { size: number; used: number } | null {
  if (!isRecord(value)) return null;
  const used = firstFiniteNumber(value, LOCAL_USED_KEYS);
  const size = firstFiniteNumber(value, LOCAL_SIZE_KEYS) ?? fallbackSize ?? null;
  if (used === null || size === null || size <= 0 || used < 0) return null;
  return { size, used };
}

function extractBalancedJsonObject(text: string, start: number): unknown | null {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1)) as unknown;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function fallbackContextSize(model?: LocalSessionUsageModel): number {
  return (
    resolveModelContextWindow({
      agentType: model?.agentType ?? 'antigravity-acp',
      modelId: model?.modelId,
      modelLabel: model?.modelLabel,
    }) ?? GEMINI_DEFAULT_CONTEXT_WINDOW
  );
}

function withModelId(
  usage: { size: number; used: number },
  model?: LocalSessionUsageModel
): LocalSessionContextUsage {
  const modelId = model?.modelId?.trim();
  return modelId ? { ...usage, modelId } : usage;
}

function interpretUsageUpdate(
  payload: unknown,
  fallbackSize: number
): { size: number; used: number } | null {
  if (!isRecord(payload) || !isRecord(payload.usageUpdate)) return null;
  const total = payload.usageUpdate.total;
  const firstAgent = Array.isArray(payload.usageUpdate.agents)
    ? payload.usageUpdate.agents[0]
    : null;
  const agentUsage = isRecord(firstAgent) ? firstAgent.usage : null;
  return readUsedSize(total, fallbackSize) ?? readUsedSize(agentUsage, fallbackSize);
}

/** Last embedded `usageUpdate` in stderr text or a sqlite blob decoded as text. */
export function parseLocalSessionUsageText(
  text: string,
  model?: LocalSessionUsageModel
): LocalSessionContextUsage | null {
  const fallbackSize = fallbackContextSize(model);
  let from = text.length;
  while (from > 0) {
    const markerAt = text.lastIndexOf(USAGE_UPDATE_MARKER, from - 1);
    if (markerAt < 0) return null;
    const start = text.lastIndexOf('{', markerAt);
    if (start >= 0) {
      const parsed = interpretUsageUpdate(extractBalancedJsonObject(text, start), fallbackSize);
      if (parsed) return withModelId(parsed, model);
    }
    from = markerAt;
  }
  return null;
}

/** Last `usageUpdate` carried in a transcript.jsonl `content` string. */
export function parseLocalTranscriptJsonl(
  text: string,
  model?: LocalSessionUsageModel
): LocalSessionContextUsage | null {
  let last: LocalSessionContextUsage | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let body = trimmed;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed) && typeof parsed.content === 'string') body = parsed.content;
    } catch {
      body = trimmed;
    }
    const usage = parseLocalSessionUsageText(body, model);
    if (usage) last = usage;
  }
  return last;
}

function isSafeConversationId(conversationId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(conversationId);
}

function joinUnder(root: string, ...parts: string[]): string {
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  return [root.replace(/[\\/]+$/, ''), ...parts].join(separator);
}

/** Desktop store first, then the CLI store. An unsafe id yields no paths. */
export function localAntigravitySessionUsagePaths(
  homeDir: string,
  conversationId: string
): string[] {
  if (!isSafeConversationId(conversationId)) return [];
  const stores = ['antigravity', 'antigravity-cli'] as const;
  return stores.flatMap((store) => [
    joinUnder(homeDir, '.gemini', store, 'conversations', `${conversationId}.db`),
    joinUnder(
      homeDir,
      '.gemini',
      store,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    ),
  ]);
}

export function readLocalAntigravitySessionUsage(input: {
  homeDir: string;
  conversationId: string;
  readFile: (filePath: string) => Uint8Array | string | null;
  model?: LocalSessionUsageModel;
}): LocalSessionContextUsage | null {
  for (const filePath of localAntigravitySessionUsagePaths(input.homeDir, input.conversationId)) {
    let raw: Uint8Array | string | null;
    try {
      raw = input.readFile(filePath);
    } catch {
      continue;
    }
    if (raw == null) continue;
    const text =
      typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: false }).decode(raw);
    const usage = filePath.endsWith('.jsonl')
      ? parseLocalTranscriptJsonl(text, input.model)
      : parseLocalSessionUsageText(text, input.model);
    if (usage) return usage;
  }
  return null;
}
