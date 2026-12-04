const { chromium } = require('../../node_modules/.pnpm/playwright@1.58.2/node_modules/playwright');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    for (const [name, width, height] of [['phone', 390, 844], ['desktop', 1440, 900]]) {
      const page = await browser.newPage({ viewport: { width, height }, isMobile: name === 'phone', hasTouch: name === 'phone' });
      await page.goto(`http://127.0.0.1:${process.env.WF_PORT_BASE}/local/jiangong`, { waitUntil: 'domcontentloaded' });
      const toggle = page.getByRole('button', { name: /^\d+ 要你看$|^\d+ need your attention$/ });
      await toggle.waitFor({ timeout: 30000 });
      await page.screenshot({ path: `output/playwright/needsyou-${name}-before.png` });
      const count = parseInt(await toggle.innerText(), 10);
      await toggle.focus();
      await page.keyboard.press('Enter');
      const cards = page.locator('[data-card-id]');
      assert.equal(await cards.count(), count);
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await page.screenshot({ path: `output/playwright/needsyou-${name}-after.png` });
      console.log(`${name} ${width}×${height}: ${count} shown; Enter activates the filter`);
      await page.close();
    }
  } finally { await browser.close(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
