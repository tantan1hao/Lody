import { describe, expect, it } from 'vitest';
import { CODEX_SPARK_LIMIT_ID, getRateLimitEntryKey } from '@lody/shared';

import {
  canShowSubscriptionRateLimits,
  formatRateLimitWindowShortLabel,
  getAgentRateLimitWindows,
  getContextWindowUsageData,
  getRateLimitRemainingPercent,
  resolveAgentRateLimitForModel,
  resolveDisplayedContextWindowUsage,
  type MachineRateLimits,
} from '../src/lib/session-usage';

const usage = (overrides: Partial<MachineRateLimits[string]> = {}): MachineRateLimits[string] => ({
  limitId: 'codex',
  scope: { providerId: 'codex' },
  planName: null,
  windows: [
    {
      usedPercent: 25,
      windowDurationSeconds: 5 * 60 * 60,
      resetsAtEpochSeconds: null,
    },
    {
      usedPercent: 40,
      windowDurationSeconds: 7 * 24 * 60 * 60,
      resetsAtEpochSeconds: null,
    },
  ],
  ...overrides,
});

describe('session usage', () => {
  it('rebases the context denominator when the picker leaves the recorded model', () => {
    expect(
      resolveDisplayedContextWindowUsage({
        usage: { size: 200_000, used: 40_000, modelId: 'sonnet' },
        agentType: 'claude',
        modelId: 'claude-fable-5[1m]',
        modelLabel: 'Fable',
      })
    ).toEqual({ size: 1_000_000, used: 40_000, modelId: 'claude-fable-5[1m]' });
  });

  it('keeps a learned Claude window while the picker stays on that model', () => {
    expect(
      resolveDisplayedContextWindowUsage({
        usage: { size: 1_000_000, used: 120_000, modelId: 'sonnet' },
        agentType: 'claude',
        modelId: 'sonnet',
      })
    ).toEqual({ size: 1_000_000, used: 120_000, modelId: 'sonnet' });
  });

  it('shows a Gemini window at 0% before Antigravity reports usage', () => {
    expect(
      resolveDisplayedContextWindowUsage({
        usage: null,
        agentType: 'antigravity-acp',
        modelId: 'gemini-3.7-flash-high',
      })
    ).toEqual({ size: 1_048_576, used: 0, modelId: 'gemini-3.7-flash-high' });
  });

  it('derives remaining context tokens and clamps over-capacity usage', () => {
    expect(getContextWindowUsageData({ size: 128_000, used: 32_000 })).toMatchObject({
      remainingTokens: 96_000,
      usedPercentage: 25,
      remainingPercentage: 75,
    });
    expect(getContextWindowUsageData({ size: 100, used: 120 })).toMatchObject({
      remainingTokens: 0,
      usedPercentage: 100,
      remainingPercentage: 0,
    });
    expect(getContextWindowUsageData({ size: 0, used: 0 })).toBeNull();
  });

  it('derives remaining quota from the normalized percentage scale', () => {
    expect(getRateLimitRemainingPercent(25)).toBe(75);
    expect(getRateLimitRemainingPercent(55)).toBe(45);
    expect(getRateLimitRemainingPercent(100)).toBe(0);
    expect(getRateLimitRemainingPercent(1)).toBe(99);
    expect(getRateLimitRemainingPercent(0.5)).toBe(99.5);
  });

  it('uses provider-reported window durations instead of positional 5h/7d labels', () => {
    const windows = getAgentRateLimitWindows(
      usage({
        windows: [
          {
            usedPercent: 29,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: 1784505071,
          },
        ],
      })
    );

    expect(windows).toEqual([
      {
        usedPercent: 29,
        remainingPercent: 71,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1784505071,
      },
    ]);
    expect(formatRateLimitWindowShortLabel(windows[0]!.windowDurationSeconds)).toBe('7d');
  });

  it('reads canonical fixed windows without provider-specific interpretation', () => {
    expect(getAgentRateLimitWindows(usage())).toMatchObject([
      { usedPercent: 25, windowDurationSeconds: 18_000 },
      { usedPercent: 40, windowDurationSeconds: 604_800 },
    ]);
  });

  it('keeps sub-one-percent Grok usage on the percentage scale', () => {
    expect(
      getAgentRateLimitWindows(
        usage({
          scope: { providerId: 'grok' },
          windows: [
            {
              usedPercent: 0.5,
              windowDurationSeconds: 604_800,
              resetsAtEpochSeconds: 1784505071,
            },
          ],
        })
      )
    ).toEqual([
      {
        usedPercent: 0.5,
        remainingPercent: 99.5,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1784505071,
      },
    ]);
  });

  it('preserves an explicitly reported single weekly Codex window', () => {
    expect(
      getAgentRateLimitWindows(
        usage({
          windows: [
            {
              usedPercent: 29,
              windowDurationSeconds: 604_800,
              resetsAtEpochSeconds: 1784505071,
            },
          ],
        })
      )
    ).toEqual([
      {
        usedPercent: 29,
        remainingPercent: 71,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1784505071,
      },
    ]);
  });

  it('preserves labeled scoped weekly windows alongside the shared weekly window', () => {
    const windows = getAgentRateLimitWindows(
      usage({
        scope: { providerId: 'claude' },
        limitId: 'claude',
        planName: 'Max',
        windows: [
          {
            usedPercent: 1,
            windowDurationSeconds: 5 * 60 * 60,
            resetsAtEpochSeconds: 1795856400,
          },
          {
            usedPercent: 7,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: 1796299200,
          },
          {
            label: 'Fable',
            usedPercent: 12,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: 1796299200,
          },
        ],
      })
    );

    expect(windows).toEqual([
      {
        usedPercent: 1,
        remainingPercent: 99,
        windowDurationSeconds: 18_000,
        resetsAtEpochSeconds: 1795856400,
      },
      {
        usedPercent: 7,
        remainingPercent: 93,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1796299200,
      },
      {
        label: 'Fable',
        usedPercent: 12,
        remainingPercent: 88,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1796299200,
      },
    ]);
    expect(formatRateLimitWindowShortLabel(604_800, 'Fable')).toBe('7d · Fable');
    expect(formatRateLimitWindowShortLabel(null, 'Fable')).toBe('Fable');
  });

  it('selects the quota tier that matches the current Codex model', () => {
    const rateLimits: MachineRateLimits = {
      [getRateLimitEntryKey('codex', 'codex')]: usage({ limitId: 'codex' }),
      [getRateLimitEntryKey('codex', CODEX_SPARK_LIMIT_ID)]: usage({
        limitId: CODEX_SPARK_LIMIT_ID,
        limitName: 'GPT-5.3-Codex-Spark',
        sevenDay: 88,
      }),
    };

    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        modelId: 'gpt-5.3-codex-spark',
      })?.limitId
    ).toBe(CODEX_SPARK_LIMIT_ID);
    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        modelId: 'gpt-5.4',
      })?.limitId
    ).toBe('codex');
  });

  it('does not show a model-specific tier beside a different selected model', () => {
    const rateLimits: MachineRateLimits = {
      [getRateLimitEntryKey('codex', CODEX_SPARK_LIMIT_ID)]: usage({
        limitId: CODEX_SPARK_LIMIT_ID,
        limitName: 'GPT-5.3-Codex-Spark',
      }),
    };

    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        modelId: 'gpt-5.4',
      })
    ).toBeNull();
  });

  it('shows official and registry quota, but hides custom endpoints and branded presets', () => {
    expect(
      canShowSubscriptionRateLimits({
        cliType: 'builtin',
        agentType: 'codex',
        config: { env: {} },
      })
    ).toBe(true);
    expect(
      canShowSubscriptionRateLimits({
        cliType: 'builtin',
        agentType: 'grok',
        config: { env: { XAI_API_KEY: 'xai-test' } },
      })
    ).toBe(true);
    expect(
      canShowSubscriptionRateLimits({
        cliType: 'registry',
        agentType: 'cursor',
      })
    ).toBe(true);
    expect(
      canShowSubscriptionRateLimits({
        cliType: 'registry',
        agentType: 'antigravity-acp',
      })
    ).toBe(true);
    expect(
      canShowSubscriptionRateLimits({
        cliType: 'builtin',
        agentType: 'claude',
        config: { env: { ANTHROPIC_BASE_URL: 'https://example.com' } },
      })
    ).toBe(false);
    expect(
      canShowSubscriptionRateLimits({
        cliType: 'custom',
        agentType: 'custom-agent',
      })
    ).toBe(false);
  });
});
