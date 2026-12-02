// @vitest-environment jsdom
import React, { act } from 'react';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL as NodeURL } from 'node:url';

const stylesheetPath = fileURLToPath(
  new NodeURL('../../tailwind/index.css', import.meta.url)
);
const actionHomeStylesheetPath = fileURLToPath(
  new NodeURL('../../components/mobile/mobile-action-home.css', import.meta.url)
);

let browser: Browser;
let mobileCss: string;

beforeAll(async () => {
  // The action-home rules ship in their own stylesheet imported by the screen,
  // so the compiled product CSS is both sheets concatenated.
  const source =
    readFileSync(stylesheetPath, 'utf8') + '\n' + readFileSync(actionHomeStylesheetPath, 'utf8');
  mobileCss = (await postcss([tailwindcss()]).process(source, { from: stylesheetPath })).css;
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
}, 60_000);

afterAll(async () => {
  await browser?.close();
}, 30_000);

async function openHome(dark = false): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    colorScheme: dark ? 'dark' : 'light',
  });
  await page.setContent(`
    <style>* { animation: none !important; transition: none !important; }</style>
    <style>${mobileCss}</style>
    <main class="mobile-home-app mobile-action-home">
      <section class="mobile-action-overview">
        <div class="mobile-action-aurora"></div>
        <p class="mobile-action-greeting">长官，你好</p>
        <p class="mobile-action-subtitle">今晚想聊点什么呢？</p>
        <article class="mobile-glass-card mobile-action-card" data-mobile-action-card="decisions">
          <h2>要长官定的事</h2>
          <p>两件待拍板的事</p>
          <button class="mobile-action-button">去看</button>
        </article>
        <div class="mobile-tabbar-glass">Tabbar</div>
    </section>
    </main>
  `);
  await page.locator('html').evaluate((element, isDark) => {
    element.classList.toggle('dark', isDark as boolean);
    element.dataset.glass = 'on';
  }, dark);
  return page;
}

async function readStyles(page: Page) {
  return page.evaluate(() => {
    const style = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error('Missing ' + selector);
      return getComputedStyle(element);
    };
    const card = style('.mobile-action-card');
    const button = style('.mobile-action-button');
    const aurora = style('.mobile-action-aurora');
    return {
      home: style('.mobile-action-home').backgroundColor,
      greeting: {
        color: style('.mobile-action-greeting').color,
        size: style('.mobile-action-greeting').fontSize,
        weight: style('.mobile-action-greeting').fontWeight,
        family: style('.mobile-action-greeting').fontFamily,
      },
      subtitle: style('.mobile-action-subtitle').color,
      card: {
        radius: card.borderRadius,
        background: card.backgroundColor,
        borderWidth: card.borderTopWidth,
        borderColor: card.borderTopColor,
        shadow: card.boxShadow,
        filter: card.backdropFilter,
      },
      button: {
        radius: button.borderRadius,
        background: button.backgroundColor,
        color: button.color,
        weight: button.fontWeight,
        width: button.width,
      },
      aurora: {
        filter: aurora.filter,
        opacity: aurora.opacity,
        height: aurora.height,
      },
    };
  });
}

describe('mobile action home visuals', () => {
  it('uses a near-white cool background, soft aurora, plain white glass cards', async () => {
    const page = await openHome();
    try {
      const s = await readStyles(page);
      expect(s.home).toBe('rgb(245, 245, 247)');
      expect(s.subtitle).toBe('rgb(138, 138, 143)');
      expect(s.greeting.color).toBe('rgb(28, 28, 30)');
      expect(s.card.radius).toBe('28px');
      expect(parseFloat(s.card.borderWidth)).toBeLessThanOrEqual(1);
      expect(s.card.background).toBe('rgba(255, 255, 255, 0.72)');
      expect(s.card.shadow).toContain('rgba(0, 0, 0, 0.06)');
      expect(s.card.filter).toContain('blur(20px)');
      expect(s.button.radius).toBe('9999px');
      expect(s.button.weight).toBe('600');
      expect(parseFloat(s.aurora.height)).toBeGreaterThan(200);
      expect(s.aurora.filter).toContain('blur(38px)');
    } finally {
      await page.close();
    }
  });

  it('keeps the dark palette readable', async () => {
    const page = await openHome(true);
    try {
      const s = await readStyles(page);
      expect(s.home).toBe('rgb(17, 17, 19)');
      expect(s.greeting.color).toBe('rgb(245, 245, 247)');
      expect(s.card.background).toBe('rgba(38, 38, 42, 0.6)');
      expect(s.button.color).toBe('rgb(242, 242, 247)');
    } finally {
      await page.close();
    }
  });
});
