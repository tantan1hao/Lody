import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(new URL('../../packages/components/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');

async function startFixture({ dist, board }) {
  const child = spawn('bash', ['scripts/dev-mobile-full.sh'], {
    cwd: repo,
    env: {
      ...process.env,
      LODY_BOARD_JSON: board,
      LODY_DEV_ATTACH_CLIENT: '1',
      LODY_DEV_STREAMS_URL: '',
      LODY_DEV_DIST_DIR: dist,
      LODY_DEV_LORO_BIN: join(repo, 'node_modules/.pnpm/node_modules/.bin/loro'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const stop = async () => {
    child.kill('SIGTERM');
    await closed;
  };
  let output = '';
  const ready = new Promise((resolve) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      const origin = /^mobile full entry: (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(output)?.[1];
      if (origin) resolve(origin);
    });
  });
  try {
    const origin = await Promise.race([
      ready,
      closed.then(([code]) => {
        throw new Error(`Web fixture exited (${code}): ${output}`);
      }),
      delay(45_000, undefined, { ref: false }).then(() => {
        throw new Error(`Web fixture startup timed out: ${output}`);
      }),
    ]);
    console.log(output.trim());
    return { origin, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const scenarios = [
  { name: 'desktop-zh', locale: 'zh-CN', mobile: false },
  { name: 'desktop-en', locale: 'en-US', mobile: false },
  { name: 'phone-zh', locale: 'zh-CN', mobile: true },
];

async function checkAbout(browser, scenario, fixture, build, shots) {
  const { name, locale, mobile } = scenario;
  const about = locale === 'zh-CN' ? '关于' : 'About';
  const versionLabel = locale === 'zh-CN' ? '版本' : 'Version';
  const builtAt = new Date(build.builtAt).toLocaleString(locale === 'zh-CN' ? 'zh-CN' : 'en', {
    timeZone: 'Asia/Shanghai',
    timeZoneName: 'shortOffset',
  });
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const context = await browser.newContext({
    locale,
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    timezoneId: 'America/Los_Angeles',
  });
  try {
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === fixture.origin ? route.continue() : route.abort()
    );
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on('pageerror', (error) => console.error(`${name}: ${error}`));
    page.on('console', (message) => {
      if (message.type() === 'error' && message.text().includes('RangeError')) {
        console.error(`${name}: ${message.text()}`);
      }
    });
    const visibleText = (text) =>
      page.getByText(text, { exact: true }).filter({ visible: true }).first();
    const verifyValues = async () => {
      for (const text of [versionLabel, build.version, build.commit, builtAt]) {
        await expect(visibleText(text)).toBeInViewport({ ratio: 1, timeout: 5000 });
      }
    };
    const screenshot = (suffix) =>
      shots &&
      page.screenshot({
        path: join(shots, `${name}-${suffix}.png`),
        animations: 'disabled',
      });
    try {
      await page.goto(fixture.origin);
      const settings = page
        .getByRole('button', { name: /^(Settings|设置)$/ })
        .filter({ visible: true })
        .first();
      await settings.click();
      await visibleText(about).click();
      await verifyValues();
      await screenshot('about');

      await page.goto(fixture.origin);
      await page.getByRole('button', { name: `${about} · v${build.version}`, exact: true }).click();
      await verifyValues();
      await screenshot('shortcut');
      console.log(
        `${name} ${viewport.width}×${viewport.height}｜${build.version}｜${build.commit}｜${builtAt}`
      );
    } catch (error) {
      await screenshot('error');
      throw error;
    }
  } finally {
    await context.close();
  }
}

export async function verifyAboutPages(dist, build, shots) {
  const directory = await mkdtemp(join(tmpdir(), 'lody-about-fixture-'));
  try {
    if (shots) await mkdir(shots, { recursive: true });
    const board = join(directory, 'board.json');
    await writeFile(board, JSON.stringify({ wfBoard: { at: 0, cards: [], holds: [] } }));
    const fixture = await startFixture({ dist, board });
    try {
      const response = await fetch(`${fixture.origin}/.well-known/lody-oss.json`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).controlOrigin, fixture.origin);
      const channel = existsSync(chromium.executablePath()) ? undefined : 'chrome';
      const browser = await chromium.launch({ headless: true, channel });
      try {
        const failures = [];
        for (const scenario of scenarios) {
          try {
            await checkAbout(browser, scenario, fixture, build, shots);
          } catch (error) {
            console.error(scenario.name, error);
            failures.push(error);
          }
        }
        assert.equal(
          failures.length,
          0,
          'Each locale and viewport must display the build information'
        );
      } finally {
        await browser.close();
      }
    } finally {
      await fixture.stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
