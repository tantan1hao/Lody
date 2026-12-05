import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function getBuildInfo() {
  const manifest: { version?: string } = JSON.parse(
    readFileSync(new URL('../../apps/electron/package.json', import.meta.url), 'utf8')
  );
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: new URL('../../', import.meta.url),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Source archives can be built without Git metadata.
  }

  const shanghaiTime = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
  return {
    version: manifest.version ?? '0.0.0',
    commit,
    builtAt: `${shanghaiTime.replace(' ', 'T')}+08:00`,
  };
}

export function defineBuildInfo(info = getBuildInfo()) {
  return {
    __APP_VERSION__: JSON.stringify(info.version),
    __GIT_COMMIT__: JSON.stringify(info.commit),
    __BUILD_DATE__: JSON.stringify(info.builtAt),
  };
}
