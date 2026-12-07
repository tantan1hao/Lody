import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const copyOptions = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };

export function git(args, cwd = root) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export async function prepareRelease(checkout, ref) {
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

export async function buildRef(dist) {
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  const commit = /<meta name="lody-commit" content="([0-9a-f]+)">/.exec(html)?.[1];
  assert.ok(commit, `Missing build commit in ${dist}`);
  return commit;
}
