export type ArchiveProjectNameSource = {
  catalog?: { name?: string | null; rootPath?: string | null } | null;
  removal?: { projectName?: string | null; originalRootPath?: string | null } | null;
  wfProject?: string | null;
  workspacePath?: string | null;
  githubRepoFullName?: string | null;
  repoFullName?: string | null;
};

export type ArchiveProjectName =
  | { kind: 'present'; name: string; path: string | null }
  | { kind: 'removed'; name: string; path: string | null }
  | { kind: 'unknown' };

function text(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function lastSegment(value: string | null | undefined): string | null {
  const trimmed = text(value);
  if (!trimmed) return null;
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

export function resolveArchiveProjectName(source: ArchiveProjectNameSource): ArchiveProjectName {
  const catalogPath = text(source.catalog?.rootPath);
  const catalogName = text(source.catalog?.name) ?? lastSegment(catalogPath);
  if (source.catalog && catalogName) {
    return { kind: 'present', name: catalogName, path: catalogPath };
  }

  const removedPath = text(source.removal?.originalRootPath) ?? text(source.workspacePath);
  const removedName =
    text(source.removal?.projectName) ??
    text(source.wfProject) ??
    lastSegment(removedPath) ??
    lastSegment(source.githubRepoFullName) ??
    lastSegment(source.repoFullName);

  if (!removedName) return { kind: 'unknown' };
  if (source.catalog) return { kind: 'present', name: removedName, path: catalogPath };
  return { kind: 'removed', name: removedName, path: removedPath };
}

export function formatArchiveLocalGroupName(
  identity: ArchiveProjectName,
  removedNamed: (name: string) => string
): string | null {
  if (identity.kind === 'unknown') return null;
  if (identity.kind === 'removed') return removedNamed(identity.name);
  return identity.name;
}
