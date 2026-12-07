import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlib } from 'node:zlib';
import { measureColdStartFixture } from '../cold-start-session-browser.mjs';
import { assertDeferredDownloadRecovery } from '../cold-start-deferred-browser.mjs';
import { assertColdRpcRecovery } from '../cold-start-rpc-browser.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const currentDist = join(root, 'apps/web-oss/dist');
const sampleCount = 5;
const brotli = promisify(brotliCompress);
const copyOptions = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };

function git(args, cwd = root) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function prepareRelease(checkout, ref) {
  // The temporary checkout owns its Git metadata. Its dependency tree comes
  // from the provisioned task checkout, with pnpm's relative links preserved.
  git(['clone', '--shared', '--no-checkout', root, checkout]);
  git(['checkout', '--detach', ref], checkout);
  git(['diff', '--quiet', ref, 'HEAD', '--', 'pnpm-lock.yaml', 'patches']);

  const packages = git(['ls-tree', '--name-only', ref, 'packages/']).split('\n');
  const gitlinks = new Set(
    git(['ls-tree', ref, 'packages/'])
      .split('\n')
      .filter((entry) => entry.startsWith('160000 '))
      .map((entry) => entry.split('\t')[1])
  );
  for (const dir of ['.', 'apps/web-oss', ...packages]) {
    if (gitlinks.has(dir)) {
      // The executor stages initialized submodules with the dependency tree.
      // Only the staged package entry points and source are needed by Vite.
      git(['diff', '--quiet', ref, 'HEAD', '--', dir]);
      for (const entry of ['package.json', 'src', 'dist']) {
        await copyIfPresent(join(dir, entry), checkout);
      }
    }
    await copyIfPresent(join(dir, 'node_modules'), checkout);
  }

  execFileSync('pnpm', ['-C', join(checkout, 'apps/web-oss'), 'build'], { stdio: 'inherit' });
}

async function copyIfPresent(relativePath, checkout) {
  try {
    await cp(join(root, relativePath), join(checkout, relativePath), copyOptions);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function buildRef(dist) {
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  const commit = /<meta name="lody-commit" content="([0-9a-f]+)">/.exec(html)?.[1];
  assert.ok(commit, `Missing build commit in ${dist}`);
  return commit;
}

function summarize(ref, samples) {
  const median = [...samples].sort((a, b) => a.downloadedBytes - b.downloadedBytes)[
    Math.floor(samples.length / 2)
  ];
  const files = new Map();
  for (const { path, bytes } of median.transfers) {
    files.set(path, (files.get(path) ?? 0) + bytes);
  }
  return {
    ref,
    runs_ms: samples.map((sample) => sample.homeContentMs),
    kb_before_home: median.downloadedBytes / 1000,
    files_before_home: [...files.entries()]
      .sort(([, left], [, right]) => right - left)
      .map(([u, bytes]) => ({ u, kb: bytes / 1000 })),
  };
}

async function measureRun({ side, dist, index, proof, warm = false }) {
  const name = `${warm ? 'warm-' : ''}${side}-${index}`;
  const { code, result } = await measureColdStartFixture({
    dist,
    screenshot: warm && index === sampleCount ? join(proof, 'cold-home.png') : undefined,
    firstTap: warm,
    immediateTap: !warm,
  });
  await writeFile(join(proof, `${name}.json`), JSON.stringify({ code, ...result }, null, 2) + '\n');
  assert.ok(result.homeContentMs > 0, `${name}: ${result.outcome}`);
  assert.deepEqual(result.pageErrors, [], `${name}: browser errors`);
  assert.equal(result.home, 'task-rows', `${name}: expected both synthetic tasks at first paint`);
  if (side === 'after') {
    assert.equal(code, 0, `${name} exceeded the existing cold-start gate`);
    assert.deepEqual(
      result.transfers.filter(({ path }) =>
        /\/(?:chat-landing|mobile-chat-list-entry|session-detail|workspace-machine-rpc|workspace-document-mirrors)-[\w-]{8}\.js$/.test(
          path
        )
      ),
      [],
      `${name}: a deferred module started before home`
    );
  }
  console.log(
    `${name}: ${result.homeContentMs} ms, ${result.downloadedBytes} bytes (${result.home})`
  );
  return result;
}

async function compareBrotli(dist, files) {
  const assets = new Set(await readdir(join(dist, 'assets')));
  const comparisons = [];
  for (const { u } of files.filter(({ u }) => assets.has(u.slice('/assets/'.length))).slice(0, 3)) {
    assert.ok(u.startsWith('/assets/'));
    const path = join(dist, u);
    const original = await readFile(path);
    const gzipBytes = (await readFile(`${path}.gz`)).length;
    const compressed = await brotli(original, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11 } });
    comparisons.push({
      path: u,
      gzipBytes,
      brotliBytes: compressed.length,
      savedKb: (gzipBytes - compressed.length) / 1000,
    });
  }
  return comparisons;
}

assert.equal(process.argv.length, 3, 'Usage: node cold-bytes-measure.mjs <proof-directory>');
const proof = resolve(process.argv[2]);
await mkdir(proof, { recursive: true });
const baselineRef = git(['rev-parse', 'origin/release']);
const afterRef = git(['rev-parse', 'HEAD']);
const checkout = await mkdtemp(join(proof, '.release-'));
try {
  assert.ok(
    afterRef.startsWith(await buildRef(currentDist)),
    'Rebuild apps/web-oss at the current HEAD'
  );
  await assertColdRpcRecovery({ dist: currentDist, log: join(proof, 'rpc-recovery.jsonl') });
  await assertColdRpcRecovery({
    dist: currentDist,
    log: join(proof, 'rpc-exhaustion.jsonl'),
    exhaust: true,
  });
  await assertDeferredDownloadRecovery({
    dist: currentDist,
    log: join(proof, 'deferred-recovery.json'),
  });
  await prepareRelease(checkout, baselineRef);
  const releaseDist = join(checkout, 'apps/web-oss/dist');
  assert.ok(baselineRef.startsWith(await buildRef(releaseDist)));

  const baselineSamples = [];
  const afterSamples = [];
  for (let index = 1; index <= sampleCount; index++) {
    baselineSamples.push(await measureRun({ side: 'baseline', dist: releaseDist, index, proof }));
    afterSamples.push(await measureRun({ side: 'after', dist: currentDist, index, proof }));
  }
  const baseline = summarize(baselineRef, baselineSamples);
  const after = summarize(afterRef, afterSamples);
  const homeComplete = afterSamples.every(
    (sample) => sample.homeComplete && sample.home === 'task-rows'
  );
  const warmSamples = [];
  for (let index = 1; index <= sampleCount; index++) {
    warmSamples.push(
      await measureRun({ side: 'after', dist: currentDist, index, proof, warm: true })
    );
  }
  const median = (values) => [...values].sort((left, right) => left - right)[2];
  const taps = warmSamples.map((sample) => sample.firstTap);
  assert.ok(taps.every(({ files }) => files.every(({ path }) => !path.endsWith('.js'))));
  const firstTap = { ms: median(taps.map(({ ms }) => ms)), kb: median(taps.map(({ kb }) => kb)) };
  const prefetch = taps
    .map(({ prefetch }) => ({
      kb: prefetch.reduce((sum, file) => sum + file.bytes, 0) / 1000,
      files: prefetch,
    }))
    .sort((left, right) => left.kb - right.kb)[2];
  assert.ok(
    taps.every(({ prefetch }) => prefetch.every(({ path }) => !/\/session-detail-/.test(path)))
  );
  const immediate = (samples) => {
    const taps = samples.map(({ immediateTap }) => immediateTap);
    assert.ok(taps.every((tap) => tap.afterHomeMs < 250 && !tap.prefetchReadyAtClick));
    const runs_ms = taps.map(({ ms }) => ms);
    return { ms: median(runs_ms), runs_ms, kb: median(taps.map(({ kb }) => kb)) };
  };
  const immediateTap = { baseline: immediate(baselineSamples), after: immediate(afterSamples) };
  await writeFile(
    join(proof, 'cold.json'),
    JSON.stringify(
      {
        baseline,
        after,
        home_complete: homeComplete,
        first_tap: firstTap,
        immediate_tap: immediateTap,
        prefetch,
      },
      null,
      2
    ) + '\n'
  );
  await writeFile(
    join(proof, 'brotli.json'),
    JSON.stringify(await compareBrotli(currentDist, after.files_before_home), null, 2) + '\n'
  );
  console.log('Immediate chat tap:', JSON.stringify(immediateTap));
  assert.ok(
    immediateTap.after.ms <= immediateTap.baseline.ms,
    'Immediate chat tap is slower than release'
  );
} finally {
  await rm(checkout, { recursive: true, force: true });
}
