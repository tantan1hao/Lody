import { describe, expect, it } from 'vitest';
import {
  parseRadarCards,
  pickRadarCards,
  RADAR_CARDS_LIMIT,
} from '../../components/mobile/mobile-radar-cards';

describe('radar home cards', () => {
  it('parses radar delivery records and keeps the newest first', () => {
    const board = parseRadarCards({
      at: 2_000,
      cards: [
        { id: 'old', title: 'Older lead', description: 'Seen yesterday', sentAt: 1_000 },
        {
          id: 'new',
          title: 'Fresh lead',
          description: 'Seen today',
          url: 'https://example.com/lead',
          sentAt: 1_900,
        },
      ],
    });
    expect(board?.at).toBe(2_000);
    expect(board?.cards.map((card) => card.id)).toEqual(['new', 'old']);
    expect(board?.cards[0]).toEqual({
      id: 'new',
      action: 'Seen today',
      who: '',
      where: '',
      sourceKind: 'doc',
      sentAt: 1_900,
      url: 'https://example.com/lead',
      lane: 'now',
    });
  });

  it('accepts the raw JSON string a room meta round-trip produces', () => {
    const raw = JSON.stringify({
      cards: [{ id: 'd-1', title: 'Delivery', preview: 'Message preview', sentAt: 5 }],
    });
    expect(parseRadarCards(raw)?.cards).toEqual([
      {
        id: 'd-1',
        action: 'Message preview',
        who: '',
        where: '',
        sourceKind: 'group',
        sentAt: 5,
        lane: 'now',
      },
    ]);
  });

  it('rejects malformed boards and drops bad rows instead of inventing cards', () => {
    expect(parseRadarCards(null)).toBeNull();
    expect(parseRadarCards('not json')).toBeNull();
    expect(parseRadarCards({ cards: 'nope' })).toBeNull();
    const board = parseRadarCards({
      cards: [
        { id: 'ok', title: 'Keep me' },
        { id: '', title: 'No id' },
        { id: 'no-title' },
        { id: 'ok', title: 'Duplicate id' },
        { id: 'bad-url', title: 'Bad url', url: 'javascript:alert(1)' },
      ],
    });
    expect(board?.cards.map((card) => card.id)).toEqual(['ok', 'bad-url']);
    expect(board?.cards[1].url).toBeUndefined();
  });

  it('caps the list and picks the freshest machine copy', () => {
    const cards = Array.from({ length: RADAR_CARDS_LIMIT + 3 }, (_, index) => ({
      id: `c-${index}`,
      title: `Card ${index}`,
      sentAt: index,
    }));
    expect(parseRadarCards({ cards })?.cards).toHaveLength(RADAR_CARDS_LIMIT);
    expect(parseRadarCards({ cards })?.cards[0].id).toBe(`c-${RADAR_CARDS_LIMIT + 2}`);

    const machines = [
      { id: 'a', radarCards: { at: 1, cards: [{ id: 'stale', title: 'Stale' }] } },
      {
        id: 'b',
        radarCards: JSON.stringify({ at: 9, cards: [{ id: 'fresh', title: 'Fresh' }] }),
      },
      { id: 'c', radarCards: 'garbage' },
    ];
    expect(pickRadarCards(machines).map((card) => card.id)).toEqual(['fresh']);
    expect(pickRadarCards([{ id: 'empty' }])).toEqual([]);
  });
});
