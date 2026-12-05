// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { expect, it } from 'vitest';
import type { SessionHistoryParsed, SessionId } from '@lody/shared';

import { MessageRowView } from '../src/components/ai-gui/view';
import { initI18n } from '../src/i18n';

it('restores a failed bubble with its resend action and hides the failure after delivery', async () => {
  await initI18n('en');
  const sessionId = 'session-send-failure' as SessionId;
  const message = {
    id: 'original-turn',
    role: 'user',
    userId: 'test-user',
    items: [{ type: 'text', text: 'Original text' }],
    status: 'pending',
    timestamp: '2026-12-05T08:00:00.000Z',
    read: false,
  } satisfies SessionHistoryParsed;
  const storageKey = 'lody-session-send-failures';
  localStorage.setItem(storageKey, JSON.stringify({ [`${sessionId}:${message.id}`]: 'offline' }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <Provider>
          <MessageRowView sessionId={sessionId} message={message} />
        </Provider>
      );
    });
    expect(container.textContent).toContain('Original text');
    expect(container.textContent).toContain('Not sent');
    expect(container.textContent).toContain('Connection unavailable.');
    expect(
      [...container.querySelectorAll('button')].some((button) => button.textContent === 'Retry')
    ).toBe(true);

    await act(async () => {
      root.render(
        <Provider>
          <MessageRowView
            sessionId={sessionId}
            message={{ ...message, status: 'seen', read: true }}
          />
        </Provider>
      );
    });
    expect(container.querySelectorAll('[data-session-turn-id="original-turn"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Not sent');
  } finally {
    await act(async () => root.unmount());
    localStorage.removeItem(storageKey);
  }
});
