import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

// Last commit before the dispatch ACK was held until agent handoff.
export const LEGACY_CLI_REVISION = '5439d263845372073f86ba7141d91abb1a0d8813';
const exec = promisify(execFile);
const exists = (file) => fs.access(file).then(() => true, () => false);

async function mirrorModules(root, archive, relativeDir) {
  const source = path.join(root, relativeDir, 'node_modules');
  if (!(await exists(source))) return;
  const destination = path.join(archive, relativeDir, 'node_modules');
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const installed = path.join(source, entry.name);
    const mirrored = path.join(destination, entry.name);
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      await fs.mkdir(mirrored, { recursive: true });
      for (const name of await fs.readdir(installed)) {
        await linkDependency(path.join(installed, name), path.join(mirrored, name), root, archive);
      }
    } else {
      await linkDependency(installed, mirrored, root, archive);
    }
  }
}

async function linkDependency(installed, mirrored, root, archive) {
  let target = installed;
  if ((await fs.lstat(installed)).isSymbolicLink()) {
    const linked = path.resolve(path.dirname(installed), await fs.readlink(installed));
    const relative = path.relative(root, linked);
    // Keep workspace source resolution inside the historical tree. Registry
    // packages and their transitive dependencies stay in the existing store.
    if (/^packages\/[^/]+$/.test(relative)) {
      target = path.join(archive, relative);
      if (!(await exists(path.join(target, 'package.json')))) {
        throw new Error(`historical workspace dependency missing: ${relative}`);
      }
    }
  }
  await fs.symlink(target, mirrored);
}

async function archiveSource(root, runtime, name, revision, app) {
  const archive = path.join(runtime, name);
  const tarball = path.join(runtime, name + '.tar');
  await fs.mkdir(archive);
  try {
    await exec('git', ['archive', '--output', tarball, revision], { cwd: root, timeout: 35000 });
    await exec('tar', ['-xf', tarball, '-C', archive], { timeout: 35000 });
    const gitlinks = async (revision) => {
      const { stdout } = await exec('git', ['ls-tree', revision, 'packages/'], { cwd: root });
      return new Map(stdout.split('\n').flatMap((line) => {
        const match = /^160000 commit (\w+)\t(.+)$/.exec(line);
        return match ? [[match[2], match[1]]] : [];
      }));
    };
    const currentGitlinks = await gitlinks('HEAD');
    const legacyGitlinks = await gitlinks(revision);
    for (const [relative, revision] of legacyGitlinks) {
      const installed = path.join(root, relative);
      if (!(await exists(path.join(installed, 'package.json')))) continue;
      if (currentGitlinks.get(relative) !== revision) {
        throw new Error(`historical submodule ${relative} needs ${revision}`);
      }
      const target = path.join(archive, relative);
      await fs.rmdir(target);
      await fs.symlink(installed, target);
    }
    for (const entry of await fs.readdir(path.join(archive, 'packages'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relative = path.join('packages', entry.name);
      await mirrorModules(root, archive, relative);
      const installedDist = path.join(root, relative, 'dist');
      const archivedDist = path.join(archive, relative, 'dist');
      if (await exists(installedDist) && !(await exists(archivedDist))) {
        await fs.symlink(installedDist, archivedDist);
      }
    }
    await mirrorModules(root, archive, '');
    await mirrorModules(root, archive, app);
    return archive;
  } finally {
    await fs.rm(tarball, { force: true });
  }
}

async function logBuild(options, logPath, revision) {
  const write = (output) =>
    fs.writeFile(logPath, `revision=${revision}\n${output.stdout ?? ''}${output.stderr ?? ''}`);
  try {
    await write(await exec(...options));
  } catch (error) {
    await write(error);
    throw error;
  }
}

export async function buildLegacyCli(root, runtime, logPath) {
  const archive = await archiveSource(root, runtime, 'legacy-source', LEGACY_CLI_REVISION, 'apps/cli');
  const cliDir = path.join(archive, 'apps', 'cli');
  await logBuild([process.execPath, ['scripts/dev-build.mjs'], { cwd: cliDir, timeout: 90000 }], logPath, LEGACY_CLI_REVISION);
  const entry = path.join(cliDir, 'dist-dev', 'index.js');
  await fs.access(entry);
  return entry;
}

export async function buildReleaseWeb(root, runtime, logPath) {
  const { stdout } = await exec('git', ['rev-parse', 'origin/release'], { cwd: root, timeout: 5000 });
  const revision = stdout.trim();
  const archive = await archiveSource(root, runtime, 'release-web-source', revision, 'apps/web-oss');
  const cwd = path.join(archive, 'apps', 'web-oss');
  const dist = path.join(runtime, 'release-web-dist');
  try {
    await logBuild(['pnpm', ['run', 'build', '--outDir', dist], { cwd, timeout: 120000 }], logPath, revision);
    await fs.access(path.join(dist, 'index.html'));
    return { dist, revision };
  } finally {
    await fs.rm(archive, { recursive: true, force: true });
  }
}
