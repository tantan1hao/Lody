import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { measureColdStartFixture } from '../cold-start-session-browser.mjs';
import { buildRef, git, prepareRelease } from './cold-release-build.mjs';

const sampleCount = 5;
const median = (numbers) => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)];
const kb = (bytes) => bytes / 1000;

async function saveJson(file, data) {
  await writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

async function buildExtraSeconds(dist) {
  assert.ok(process.env.FLOW_SCRATCH, 'Set FLOW_SCRATCH for the build and the measurement');
  const timing = JSON.parse(
    await readFile(join(process.env.FLOW_SCRATCH, 'web-brotli-build.json'), 'utf8')
  );
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  assert.ok(html.includes(`name="lody-build-time" content="${timing.builtAt}"`));
  assert.equal(await buildRef(dist), timing.commit);
  assert.ok(Number.isFinite(timing.build_extra_s) && timing.build_extra_s > 0);
  return timing.build_extra_s;
}

async function releaseControl(proof) {
  const ref = git(['rev-parse', 'origin/release']);
  const inventoryPath = join(proof, 'release-artifacts.json');
  let inventory;
  try {
    inventory = JSON.parse(await readFile(inventoryPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (inventory?.ref !== ref) {
    const checkout = await mkdtemp(join(proof, '.release-'));
    try {
      await prepareRelease(checkout, ref);
      const dist = join(checkout, 'apps/web-oss/dist');
      assert.ok(ref.startsWith(await buildRef(dist)));
      const files = {};
      for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = join(entry.parentPath, entry.name);
        files[file.slice(dist.length + 1)] = createHash('sha256')
          .update(await readFile(file))
          .digest('hex');
      }
      inventory = { ref, files };
      await saveJson(inventoryPath, inventory);
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  }
  const names = Object.keys(inventory.files);
  assert.ok(names.includes('index.html') && names.some((name) => name.endsWith('.gz')));
  return { ref, br_files: names.filter((name) => name.endsWith('.br')).length };
}

async function manifestSidecarReferences(dist) {
  const manifests = (await readdir(dist, { recursive: true })).filter((file) =>
    /(?:^|\/)(?:.*manifest[^/]*\.(?:js|json|webmanifest)|sw\.js|index\.html|lody-deferred-imports-[^/]+\.txt)$/.test(
      file
    )
  );
  assert.ok(manifests.includes('sw.js') && manifests.includes('manifest.webmanifest'));
  const references = [];
  for (const file of manifests) {
    const contents = await readFile(join(dist, file), 'utf8');
    if (/\.br(?=["'\s<>,;?\x60\]]|$)/m.test(contents)) references.push(file);
  }
  return references;
}

async function measure({ dist, proof, name, assetEncoding, gzipOnly, keepPicture }) {
  const { code, result } = await measureColdStartFixture({
    dist,
    assetEncoding,
    gzipOnly,
    screenshot: keepPicture ? join(proof, name + '.png') : undefined,
  });
  await saveJson(join(proof, name + '.json'), { code, ...result });
  if (result.aria) await writeFile(join(proof, name + '.aria.txt'), result.aria + '\n');
  assert.ok(result.homeContentMs > 0, `${name}: ${result.outcome}`);
  assert.equal(result.home, 'task-rows', `${name}: expected both synthetic task sections`);
  assert.deepEqual(result.pageErrors, [], `${name}: browser errors`);
  assert.deepEqual(
    result.transfers.filter(({ status, error }) => error || status >= 400),
    [],
    `${name}: failed requests before home`
  );
  if (assetEncoding === 'brotli' && !gzipOnly) {
    assert.equal(code, 0, `${name}: existing cold-start budget`);
  }
  console.log(
    `${name}: ${result.homeContentMs} ms, ${result.downloadedBytes} B, complete=${result.homeComplete}`
  );
  return result;
}

function summarize(ref, encoding, samples) {
  const bytes = median(samples.map((sample) => sample.downloadedBytes));
  const { transfers } = samples.find((sample) => sample.downloadedBytes === bytes);
  const files = new Map();
  for (const { path, bytes, encoding = '' } of transfers) {
    const key = JSON.stringify([path, encoding]);
    files.set(key, (files.get(key) ?? 0) + bytes);
  }
  return {
    ref,
    encoding,
    runs_ms: samples.map((sample) => sample.homeContentMs),
    kb_before_home: kb(bytes),
    files_before_home: [...files]
      .sort(([, a], [, b]) => b - a)
      .map(([key, bytes]) => {
        const [u, enc] = JSON.parse(key);
        return { u, kb: kb(bytes), enc };
      }),
  };
}

assert.equal(
  process.argv.length,
  5,
  'Usage: node cold-br-measure.mjs <dist> <cold-proof-directory> <br-proof-directory>'
);
const [dist, coldProof, brProof] = process.argv.slice(2).map((path) => resolve(path));
await mkdir(coldProof, { recursive: true });
await mkdir(brProof, { recursive: true });

const ref = git(['rev-parse', 'HEAD']);
assert.ok(ref.startsWith(await buildRef(dist)), 'Rebuild Web OSS at the current HEAD');
const build_extra_s = await buildExtraSeconds(dist);
const negative_control = await releaseControl(brProof);
const manifestReferences = await manifestSidecarReferences(dist);
const baselineSamples = [];
const afterSamples = [];
for (let run = 1; run <= sampleCount; run++) {
  baselineSamples.push(
    await measure({
      dist,
      proof: coldProof,
      name: `gzip-${run}`,
      assetEncoding: 'gzip-dynamic',
    })
  );
  afterSamples.push(
    await measure({
      dist,
      proof: coldProof,
      name: `br-${run}`,
      assetEncoding: 'brotli',
      keepPicture: run === sampleCount,
    })
  );
}
const fallback = await measure({
  dist,
  proof: coldProof,
  name: 'gzip-fallback',
  assetEncoding: 'brotli',
  gzipOnly: true,
  keepPicture: true,
});

const baseline = summarize(ref, 'gzip', baselineSamples);
const after = summarize(ref, 'br', afterSamples);
const allSamples = [...baselineSamples, ...afterSamples, fallback];
const big = [];
for (const { u, kb: gz_kb } of baseline.files_before_home
  .filter(({ enc }) => enc === 'gzip')
  .slice(0, 3)) {
  const original = join(dist, u);
  const [raw, gzip, br] = await Promise.all([
    stat(original),
    stat(original + '.gz'),
    stat(original + '.br'),
  ]);
  big.push({
    u,
    raw_kb: kb(raw.size),
    gz_kb: kb(gzip.size),
    br_kb: kb(br.size),
    live_gzip_kb: gz_kb,
  });
}
assert.equal(big.length, 3);

function servedBigAssets(sample, encoding) {
  return big.every(({ u }) =>
    sample.transfers.some(
      (transfer) =>
        transfer.path === u &&
        transfer.encoding === encoding &&
        transfer.status === 200 &&
        transfer.endMs !== undefined &&
        transfer.endMs <= sample.homeContentMs &&
        (!u.endsWith('.wasm') || transfer.mimeType === 'application/wasm')
    )
  );
}

assert.ok(
  baselineSamples.every(
    (sample) =>
      servedBigAssets(sample, 'gzip') && sample.transfers.every(({ encoding }) => encoding !== 'br')
  )
);
assert.ok(afterSamples.every((sample) => servedBigAssets(sample, 'br')));

const home_complete = afterSamples.every(({ homeComplete }) => homeComplete);
const not_in_precache =
  manifestReferences.length === 0 &&
  allSamples.every(({ directSidecarRequests }) => directSidecarRequests.length === 0);
const no_accept_falls_back =
  fallback.homeComplete &&
  servedBigAssets(fallback, 'gzip') &&
  fallback.transfers.every(({ encoding }) => encoding !== 'br');

await saveJson(join(coldProof, 'cold.json'), { baseline, after, home_complete });
await saveJson(join(brProof, 'br.json'), {
  ref,
  big,
  build_extra_s,
  not_in_precache,
  no_accept_falls_back,
  negative_control,
});

const seconds = (ms) => (ms / 1000).toFixed(2);
const range = (runs) => `${seconds(Math.min(...runs))}–${seconds(Math.max(...runs))}`;
const savedBytes = baseline.kb_before_home - after.kb_before_home;
const savedMs = median(baseline.runs_ms) - median(after.runs_ms);
const gap = Math.min(...baseline.runs_ms) - Math.max(...after.runs_ms);
await writeFile(
  join(brProof, '压缩.md'),
  `# 手机慢网第一次打开 Lody

同一份构建 \`${ref.slice(0, 12)}\`，冷缓存、390×844、190 KB/s、100 毫秒延迟。gzip 6 级现压和 Brotli 11 级预压各跑 ${sampleCount} 遍，交替测。${home_complete ? 'Brotli 每遍出首页时，「要你处理」「在跑的事」、顶栏和三个底部页签都齐。' : '有一遍或多遍出首页时内容未齐。'}

| 到首页 | gzip 现压 | Brotli 预压 | 变化 |
|---|---:|---:|---:|
| 首页前传输量中位数（KB） | ${baseline.kb_before_home.toFixed(1)} | ${after.kb_before_home.toFixed(1)} | 少 ${savedBytes.toFixed(1)} KB |
| 首页时间中位数（秒） | ${seconds(median(baseline.runs_ms))} | ${seconds(median(after.runs_ms))} | 快 ${seconds(savedMs)} 秒 |
| 五遍最快至最慢（秒） | ${range(baseline.runs_ms)} | ${range(after.runs_ms)} | 两组间隔 ${seconds(gap)} 秒 |

| 首页三大文件（KB） | 原文件 | gzip 构建文件 | Brotli 构建文件 | gzip 现压实收 |
|---|---:|---:|---:|---:|
${big
  .map(
    ({ u, raw_kb, gz_kb, br_kb, live_gzip_kb }) =>
      `| \`${u.split('/').at(-1)}\` | ${raw_kb.toFixed(1)} | ${gz_kb.toFixed(1)} | ${br_kb.toFixed(1)} | ${live_gzip_kb.toFixed(1)} |`
  )
  .join('\n')}

预压增加 ${build_extra_s.toFixed(1)} 秒构建时间。Web 和桌面各自构建，桌面安装包没有打入 Web 的压缩副本。

## 主脑上线时做两件事

1. 从 Ubuntu 系统软件源安装 nginx 的 Brotli 静态模块包 \`libnginx-mod-http-brotli-static\`，确认模块已加载。
2. 把 Web 构建的原文件、\`.gz\`、\`.br\` 一起发布到同一目录。在实际发静态 Web 文件的 nginx location 中开启 \`brotli_static on;\` 和 \`gzip_static on;\`，包括 \`/assets/\` 内的 JS、CSS、WASM 和恢复映射。保留动态 gzip 和 \`gzip_vary on;\`，并确认 CDN 或代理按 \`Accept-Encoding\` 区分缓存。先跑 \`nginx -t\`，通过后再重载。

出问题先关 \`brotli_static\`，通过 \`nginx -t\` 后重载，浏览器会回到 gzip。要还原上线前的现压方式，再移除新增的 \`gzip_static\`，恢复原配置后检查并重载。
`
);
