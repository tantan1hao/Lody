// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { buildMobileHomeCards, MobileHomeCards } from '../../components/mobile/mobile-home-cards';

describe('mobile home action cards', () => {
  it('uses wf waits and brain waits without interpreting permission requests as decisions', () => {
    const cards = buildMobileHomeCards({
      wfCards: [
        {
          id: 'wait',
          title: 'Choose a release',
          description: 'Needs a decision',
          tone: 'wait',
          updatedAt: 0.1,
        },
        { id: 'run', title: 'Building', description: 'Running', tone: 'run', updatedAt: 0.1 },
        { id: 'old', title: 'Old result', description: 'Done', tone: 'ok', updatedAt: 0 },
        { id: 'done', title: 'Fresh result', description: 'Done', tone: 'ok', updatedAt: 0.1 },
        { id: 'failed', title: 'Failed today', description: '', tone: 'bad', updatedAt: 0.1 },
        {
          id: 'stopped',
          title: 'Stopped today',
          description: '',
          tone: 'off',
          status: 'stopped',
          updatedAt: 0.1,
        },
        {
          id: 'queued',
          title: 'Still queued',
          description: '',
          tone: 'off',
          status: 'queued',
          updatedAt: 0.1,
        },
      ],
      brainTasks: [{ id: 'brain', title: 'Confirm scope', status: '等长官' }],
      radar: [],
      now: 100,
      recentSince: 1,
    });
    expect(cards.map((card) => card.kind)).toEqual(['decisions', 'activity']);
    expect(cards[0].items.map((item) => item.id)).toEqual(['wait', 'brain']);
    expect(cards[1].items.map((item) => item.id)).toEqual(['run', 'done', 'failed', 'stopped']);
  });

  it('hides empty cards and includes only supplied radar deliveries', () => {
    expect(
      buildMobileHomeCards({ wfCards: [], brainTasks: [], radar: [], now: 0, recentSince: 0 })
    ).toEqual([]);
    const cards = buildMobileHomeCards({
      wfCards: [],
      brainTasks: [],
      radar: [
        {
          id: 'delivery-1',
          title: 'A delivered lead',
          description: 'Source evidence',
          url: 'https://example.com/lead',
        },
      ],
      now: 0,
      recentSince: 0,
    });
    expect(cards.map((card) => card.kind)).toEqual(['radar']);
  });

  it('renders one full action per card and an honest empty state', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    let opened = '';
    await act(async () =>
      root.render(
        <MobileHomeCards
          cards={buildMobileHomeCards({
            wfCards: [
              { id: 'one', title: 'Decision', description: 'Evidence', tone: 'wait', updatedAt: 0 },
            ],
            brainTasks: [],
            radar: [],
            now: 0,
            recentSince: 0,
          })}
          onOpen={(card) => {
            opened = card.kind;
          }}
        />
      )
    );
    const button = host.querySelector('button')!;
    await act(async () => button.click());
    expect(opened).toBe('decisions');
    expect(host.querySelectorAll('article')).toHaveLength(1);
    await act(async () => root.render(<MobileHomeCards cards={[]} onOpen={() => {}} />));
    expect(host.querySelectorAll('article')).toHaveLength(0);
    expect(host.textContent).toContain('Nothing needs your attention');
    await act(async () => root.unmount());
    host.remove();
  });

  it('gives each card a title, a short body, a top-right icon and one full-width capsule button', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <MobileHomeCards
          cards={buildMobileHomeCards({
            wfCards: [
              {
                id: 'one',
                title: 'Decide the release date',
                description: 'Two options remain',
                tone: 'wait',
                updatedAt: 0,
              },
            ],
            brainTasks: [],
            radar: [],
            now: 0,
            recentSince: 0,
          })}
          onOpen={() => {}}
        />
      )
    );
    const article = host.querySelector('article')!;
    expect(article.querySelector('h2')?.textContent).toBe('Decisions for you');
    expect(article.querySelector('p')?.textContent).toContain('Decide the release date');
    expect(article.querySelector('[data-mobile-card-icon]')).not.toBeNull();
    const button = article.querySelector('button')!;
    expect(button.textContent).toBe('Take a look');
    expect(button.getAttribute('data-mobile-card-action')).toBe('view');
    expect(article.getAttribute('data-mobile-card-tone')).toBe('wait');
    const icon = article.querySelector('[data-mobile-card-icon]')!;
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(icon.getAttribute('data-mobile-card-art')).toBe('decisions');
    // 问候语大、字重 600，正文不用彩色字：这些由标题/副标题的类名锁定。
    const heading = article.querySelector('h2')!;
    expect(heading.className).toContain('font-semibold');
    await act(async () => root.unmount());
    host.remove();
  });

  it('labels the activity card action as open', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <MobileHomeCards
          cards={buildMobileHomeCards({
            wfCards: [
              { id: 'run', title: 'Building', description: 'Running', tone: 'run', updatedAt: 0 },
            ],
            brainTasks: [],
            radar: [],
            now: 0,
            recentSince: 0,
          })}
          onOpen={() => {}}
        />
      )
    );
    const button = host.querySelector('button')!;
    expect(button.textContent).toBe('Open');
    expect(button.getAttribute('data-mobile-card-action')).toBe('open');
    await act(async () => root.unmount());
    host.remove();
  });
});
