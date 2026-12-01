import { describe, expect, it } from 'vitest';

import {
  buildJiangongPanoramaPath,
  isStandaloneJiangongSearch,
  parseCrossWindowMainBrainCard,
  serializeCrossWindowMainBrainCard,
} from '../src/lib/jiangong-window';

describe('jiangong-window helpers', () => {
  it('builds encoded standalone panorama route paths', () => {
    expect(buildJiangongPanoramaPath('local')).toBe('/local/jiangong?standalone=1');
    expect(buildJiangongPanoramaPath('  team space  ')).toBe(
      '/team%20space/jiangong?standalone=1'
    );
  });

  it('detects standalone mode from search object or href query strings', () => {
    expect(isStandaloneJiangongSearch({ standalone: '1' })).toBe(true);
    expect(isStandaloneJiangongSearch({ standalone: 1 })).toBe(true);
    expect(isStandaloneJiangongSearch({ standalone: true })).toBe(true);
    expect(isStandaloneJiangongSearch({}, '/local/jiangong?standalone=1')).toBe(true);
    expect(isStandaloneJiangongSearch(undefined, '#/local/jiangong?standalone=true')).toBe(
      true
    );

    expect(isStandaloneJiangongSearch({ standalone: '0' })).toBe(false);
    expect(isStandaloneJiangongSearch({}, '/local/jiangong')).toBe(false);
    expect(isStandaloneJiangongSearch(null, '#/local/sessions/abc')).toBe(false);
  });

  it('serializes and parses cross-window Main Brain card handoffs with unique envelopes', () => {
    const rawA = serializeCrossWindowMainBrainCard({
      cardId: '  agentcpm-1126-01  ',
      project: 'agentCPM',
      status: '在跑',
      title: 'pilotdeck-rs 摸底',
    });
    const rawB = serializeCrossWindowMainBrainCard({
      cardId: 'agentcpm-1126-01',
      project: 'agentCPM',
      status: '在跑',
      title: 'pilotdeck-rs 摸底',
    });

    expect(rawA).not.toBe('');
    expect(parseCrossWindowMainBrainCard(rawA)).toEqual({
      cardId: 'agentcpm-1126-01',
      project: 'agentCPM',
      status: '在跑',
      title: 'pilotdeck-rs 摸底',
    });
    expect(parseCrossWindowMainBrainCard(rawB)?.cardId).toBe('agentcpm-1126-01');
    expect(parseCrossWindowMainBrainCard(null)).toBeNull();
    expect(parseCrossWindowMainBrainCard('{not-json')).toBeNull();
    expect(
      parseCrossWindowMainBrainCard(JSON.stringify({ ts: 1, nonce: 'x', payload: { cardId: '   ' } }))
    ).toBeNull();
  });
});
