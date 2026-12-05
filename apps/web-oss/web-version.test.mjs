import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const webRoot = fileURLToPath(new URL('.', import.meta.url));

await test('production HTML identifies the Electron release and this Git build', async () => {
  const dist = await mkdtemp(join(tmpdir(), 'lody-web-version-'));
  try {
    const desktopManifest = JSON.parse(
      await readFile(new URL('../electron/package.json', import.meta.url), 'utf8'),
    );
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: webRoot,
      encoding: 'utf8',
    }).trim();
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', dist], {
      cwd: webRoot,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    const html = await readFile(join(dist, 'index.html'), 'utf8');
    const meta = (name) => new RegExp(`<meta name="${name}" content="([^"]+)">`).exec(html)?.[1];
    assert.equal(meta('lody-version'), desktopManifest.version);
    assert.equal(meta('lody-commit'), commit);
    assert.match(meta('lody-build-time') ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});
