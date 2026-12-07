import { describe, expect, it } from 'vitest';
import {
  formatArchiveLocalGroupName,
  resolveArchiveProjectName,
} from '../src/components/archive/archive-project-name';

const removedNamed = (name: string) => `${name}（已移除）`;

describe('archive project group names', () => {
  it('uses the catalog name while the project is still on this machine', () => {
    const identity = resolveArchiveProjectName({
      catalog: { name: '在册项目', rootPath: '/work/在册项目' },
    });
    expect(identity).toEqual({
      kind: 'present',
      name: '在册项目',
      path: '/work/在册项目',
    });
    expect(formatArchiveLocalGroupName(identity, removedNamed)).toBe('在册项目');
  });

  it('uses the last path segment when the catalog row has no name', () => {
    const identity = resolveArchiveProjectName({
      catalog: { name: '  ', rootPath: '/work/目录甲' },
    });
    expect(formatArchiveLocalGroupName(identity, removedNamed)).toBe('目录甲');
    expect(identity.kind).toBe('present');
  });

  it('names a removed project from the delete command, the session, or the directory', () => {
    expect(
      formatArchiveLocalGroupName(
        resolveArchiveProjectName({
          removal: { projectName: '命令甲', originalRootPath: '/work/别的' },
        }),
        removedNamed
      )
    ).toBe('命令甲（已移除）');

    expect(
      formatArchiveLocalGroupName(
        resolveArchiveProjectName({ wfProject: '卡片乙' }),
        removedNamed
      )
    ).toBe('卡片乙（已移除）');

    expect(
      formatArchiveLocalGroupName(
        resolveArchiveProjectName({ workspacePath: '/work/已删乙' }),
        removedNamed
      )
    ).toBe('已删乙（已移除）');

    expect(
      formatArchiveLocalGroupName(
        resolveArchiveProjectName({ githubRepoFullName: 'team/已删甲' }),
        removedNamed
      )
    ).toBe('已删甲（已移除）');

    expect(
      formatArchiveLocalGroupName(
        resolveArchiveProjectName({ repoFullName: 'team/仓库丙' }),
        removedNamed
      )
    ).toBe('仓库丙（已移除）');
  });

  it('prefers a recorded project name over a directory or repo leaf', () => {
    const identity = resolveArchiveProjectName({
      wfProject: '留下的名字',
      workspacePath: '/work/已删乙',
      githubRepoFullName: 'team/已删甲',
    });
    expect(formatArchiveLocalGroupName(identity, removedNamed)).toBe('留下的名字（已移除）');
    expect(identity).toMatchObject({ kind: 'removed', path: '/work/已删乙' });
  });

  it('returns unknown when the session has no project name, directory, or repo', () => {
    const identity = resolveArchiveProjectName({});
    expect(identity).toEqual({ kind: 'unknown' });
    expect(formatArchiveLocalGroupName(identity, removedNamed)).toBeNull();
  });
});
