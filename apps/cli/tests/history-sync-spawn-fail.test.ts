import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LocalProjectHistoryProvider, LocalProjectId } from '@lody/shared';
import { createLocalProjectId } from '@lody/shared/node/local-project';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listHistorySessionsForLocalProject } from '@/lib/history-session-catalog-client';
import { createLogger, type Logger } from '@/utils/logger';

vi.mock('@/agent/login-shell-env', () => ({ getLoginShellEnv: async () => ({}) }));

const fakeAdapter = `
  const { createInterface } = require('node:readline');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === 'initialize'
      ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } }
      : { sessions: [{ sessionId: 'synthetic-history', cwd: params.cwd }] };
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
`;

describe('local project history adapter startup', () => {
  const goodProvider: LocalProjectHistoryProvider = {
    cliType: 'custom',
    agentType: 'history-test',
    customAcp: { command: process.execPath, args: ['-e', fakeAdapter] },
  };
  let logger: Logger;
  let warn: ReturnType<typeof vi.spyOn<Logger, 'warn'>>;
  let scratch: string;
  let localProjectId: LocalProjectId;

  beforeEach(async () => {
    logger = createLogger({ level: 'silent' });
    warn = vi.spyOn(logger, 'warn');
    scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'lody-history-spawn-')));
    localProjectId = createLocalProjectId(scratch);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(scratch, { recursive: true, force: true });
  });

  it('rejects a missing project directory and identifies the project and reason in one warning', async () => {
    const rootPath = path.join(scratch, 'removed');
    const result = listHistorySessionsForLocalProject({
      localProjectId,
      rootPath,
      provider: goodProvider,
      logger,
    });
    await expect(result).rejects.toThrow(/project directory does not exist/i);
    expect(warn.mock.calls).toEqual([[expect.stringContaining(localProjectId)]]);
    expect(warn.mock.calls[0]?.[0]).toContain(rootPath);
  });

  it('turns native ENOENT from a missing adapter command into a request failure', async () => {
    const command = path.join(scratch, 'missing-adapter');
    const result = listHistorySessionsForLocalProject({
      localProjectId,
      rootPath: scratch,
      logger,
      provider: { ...goodProvider, customAcp: { command } },
    });
    await expect(result).rejects.toThrow(/could not start history adapter.*ENOENT/i);
    expect(warn.mock.calls).toEqual([[expect.stringContaining(command)]]);
  });

  it('warns once per project and reason within ten minutes, then warns again', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
    const rootPath = path.join(scratch, 'removed');
    const list = (projectId = localProjectId) =>
      listHistorySessionsForLocalProject({
        localProjectId: projectId,
        rootPath,
        provider: goodProvider,
        logger,
      });
    await expect(list()).rejects.toThrow(/project directory does not exist/i);
    clock.mockReturnValue(599_999);
    await expect(list()).rejects.toThrow(/project directory does not exist/i);
    expect(warn).toHaveBeenCalledTimes(1);
    await expect(list(createLocalProjectId(path.join(scratch, 'second')))).rejects.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(600_010);
    await expect(list()).rejects.toThrow(/project directory does not exist/i);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('still returns the good project catalog after another project fails', async () => {
    const good = path.join(scratch, 'good');
    await mkdir(good);
    await expect(
      listHistorySessionsForLocalProject({
        localProjectId,
        rootPath: path.join(scratch, 'removed'),
        provider: goodProvider,
        logger,
      })
    ).rejects.toThrow(/project directory does not exist/i);
    const result = await listHistorySessionsForLocalProject({
      localProjectId: createLocalProjectId(good),
      rootPath: good,
      provider: goodProvider,
      logger,
    });
    expect(result.sessions).toEqual([{ sessionId: 'synthetic-history', cwd: good }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
