// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../../../locales/en.json';
import zhCN from '../../../../../locales/zh_CN.json';
import { MobileMoreScreen, type MobileMoreEntry } from '../../components/mobile/mobile-more-screen';

describe('MobileMoreScreen', () => {
  const i18n = createInstance();
  let container: HTMLDivElement;
  let root: Root;
  let entries: MobileMoreEntry[];
  let onPin: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await i18n.use(initReactI18next).init({
      lng: 'en',
      fallbackLng: 'en',
      keySeparator: false,
      resources: {
        en: { translation: en },
        zh_CN: {
          translation: {
            ...zhCN,
            'mobile.more.pin': '固定到标签栏',
            'mobile.more.unpin': '从标签栏移除',
          },
        },
      },
      interpolation: { escapeValue: false },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    entries = [
      {
        id: 'devices',
        title: 'Devices',
        description: 'Manage machines',
        icon: <svg />,
        onOpen: vi.fn(),
      },
      {
        id: 'settings',
        title: 'Settings',
        description: 'Preferences',
        icon: <svg />,
        onOpen: vi.fn(),
      },
    ];
    onPin = vi.fn();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  function render(pinnedId: string | null = null) {
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <MobileMoreScreen entries={entries} pinnedId={pinnedId} onPin={onPin} />
        </I18nextProvider>
      );
    });
  }

  function button(label: string, scope: ParentNode = document.body) {
    const result = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.getAttribute('aria-label') === label || node.textContent === label
    );
    expect(result, `button ${label}`).toBeDefined();
    return result!;
  }

  function click(target: HTMLElement) {
    act(() => target.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
  }

  function pointer(target: HTMLElement, type: string, clientX = 20, clientY = 20) {
    act(() => {
      target.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY })
      );
    });
  }

  it('shows entry icons, titles and descriptions and opens only the tapped entry', () => {
    render();

    expect(container.textContent).toContain('Manage machines');
    expect(container.textContent).toContain('Preferences');
    expect(container.querySelector('[data-mobile-more-entry="devices"]')?.textContent).toContain(
      'Devices'
    );
    expect(container.querySelector('[data-mobile-more-entry="settings"]')?.textContent).toContain(
      'Settings'
    );
    expect(container.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
    click(button('Devices', container));

    expect(entries[0].onOpen).toHaveBeenCalledOnce();
    expect(entries[1].onOpen).not.toHaveBeenCalled();
    expect(onPin).not.toHaveBeenCalled();
  });

  it('offers a separate more button and pins, unpins or cancels without navigation', () => {
    render();
    const moreButtons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="More"]');
    expect(moreButtons).toHaveLength(2);

    click(moreButtons[0]);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Devices');
    click(button('Pin to tab bar'));
    expect(onPin).toHaveBeenLastCalledWith('devices');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    render('devices');
    click(moreButtons[0]);
    click(button('Remove from tab bar'));
    expect(onPin).toHaveBeenLastCalledWith(null);

    click(moreButtons[1]);
    click(button('Cancel'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onPin).toHaveBeenCalledTimes(2);
    expect(entries[0].onOpen).not.toHaveBeenCalled();
    expect(entries[1].onOpen).not.toHaveBeenCalled();
  });

  it('opens an interactive menu after a long press and swallows the release click', () => {
    render();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const entry = button('Devices', container);

    pointer(entry, 'pointerdown');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => vi.advanceTimersByTime(500));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    pointer(entry, 'pointerup');
    click(entry);
    expect(entries[0].onOpen).not.toHaveBeenCalled();

    click(button('Pin to tab bar'));
    expect(onPin).toHaveBeenCalledWith('devices');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    pointer(entry, 'pointerdown');
    pointer(entry, 'pointerup');
    click(entry);
    expect(entries[0].onOpen).toHaveBeenCalledOnce();
  });

  it('opens the pin menu when the browser delivers a context menu gesture', () => {
    render();
    const entry = button('Devices', container);
    const gesture = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    pointer(entry, 'pointerdown');
    act(() => entry.dispatchEvent(gesture));
    pointer(entry, 'pointerup');
    click(entry);
    expect(gesture.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Devices');
    click(button('Pin to tab bar'));
    expect(onPin).toHaveBeenCalledWith('devices');
    expect(entries[0].onOpen).not.toHaveBeenCalled();
  });

  it.each(['pointermove', 'pointercancel', 'pointerleave', 'pointerup'])(
    'cancels a pending long press on %s',
    (event) => {
      render();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const entry = button('Devices', container);

      pointer(entry, 'pointerdown');
      pointer(entry, event === 'pointerleave' ? 'pointerout' : event, 40, 20);
      act(() => vi.advanceTimersByTime(500));

      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(entries[0].onOpen).not.toHaveBeenCalled();
      expect(onPin).not.toHaveBeenCalled();
    }
  );

  it('allows small finger movement during a long press', () => {
    render();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const entry = button('Settings', container);
    pointer(entry, 'pointerdown');
    pointer(entry, 'pointermove', 23, 24);
    act(() => vi.advanceTimersByTime(500));
    pointer(entry, 'pointerup');
    click(entry);
    click(button('Cancel'));

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(entries[1].onOpen).not.toHaveBeenCalled();
    expect(onPin).not.toHaveBeenCalled();
  });

  it('keeps pin state controlled by the parent and uses the current entry callbacks', () => {
    render('devices');
    const moreButtons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="More"]');
    click(moreButtons[1]);
    click(button('Pin to tab bar'));
    expect(onPin).toHaveBeenLastCalledWith('settings');

    click(moreButtons[1]);
    expect(button('Pin to tab bar')).toBeDefined();
    render('settings');
    click(button('Remove from tab bar'));
    expect(onPin).toHaveBeenLastCalledWith(null);

    const updatedOpen = vi.fn();
    entries = [{ ...entries[1], onOpen: updatedOpen }];
    render('devices');
    expect(container.querySelectorAll('button[aria-label="More"]')).toHaveLength(1);
    click(button('Settings', container));
    expect(updatedOpen).toHaveBeenCalledOnce();
  });

  it('localizes menu controls and dismisses with Escape', async () => {
    await i18n.changeLanguage('zh_CN');
    render();
    const trigger = button('更多', container);
    click(trigger);
    expect(button('固定到标签栏')).toBeDefined();
    expect(button('取消')).toBeDefined();
    act(() => {
      button('取消').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    render('devices');
    click(trigger);
    click(button('从标签栏移除'));
    expect(onPin).toHaveBeenCalledWith(null);
  });

  it('renders an empty grid when no entries are supplied', () => {
    entries = [];
    render('missing');
    expect(container.querySelector('button')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
