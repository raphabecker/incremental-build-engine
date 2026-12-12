import { lstat } from 'node:fs/promises';
import { join, posix } from 'node:path';

export const cacheDirectoryName = '.incremental-build';

export function pathCollisionKey(projectPath: string): string {
  return projectPath.normalize('NFC').toLowerCase();
}

export function containsPath(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

const invalidFileName = /[<>:"|?*\x00-\x1f]|[. ]$/u;
const reservedFileName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/iu;

export function normalizeProjectPath(value: string, field: string): string {
  const portable = value.replaceAll('\\', '/');
  if (posix.isAbsolute(portable) || /^[a-z]:/iu.test(portable)) {
    throw new Error(`${field} must be relative to the project directory`);
  }

  const normalized = posix.normalize(portable).replace(/\/$/u, '');
  if (containsPath('..', normalized)) {
    throw new Error(`${field} escapes the project directory`);
  }
  if (normalized === '.' || containsPath(cacheDirectoryName, pathCollisionKey(normalized))) {
    throw new Error(`${field} must name a path inside the project, outside ${cacheDirectoryName}`);
  }
  if (normalized.split('/').some((part) => invalidFileName.test(part) || reservedFileName.test(part))) {
    throw new Error(`${field} contains a filename that is invalid across platforms`);
  }

  return normalized;
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export async function validateExistingProjectPath(
  projectRoot: string,
  projectPath: string,
  kind: 'input' | 'output',
  taskId: string,
): Promise<void> {
  const parts = projectPath.split('/');
  const description = `Task ${JSON.stringify(taskId)} ${kind} ${JSON.stringify(projectPath)}`;
  let currentPath = projectRoot;

  for (const [index, part] of parts.entries()) {
    currentPath = join(currentPath, part);
    const info = await statIfPresent(currentPath);
    if (!info) {
      return;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`${description} traverses a symbolic link at ${JSON.stringify(currentPath)}`);
    }

    if (index < parts.length - 1) {
      if (!info.isDirectory()) {
        throw new Error(`${description} has a parent that is not a directory at ${JSON.stringify(currentPath)}`);
      }
    } else if (!info.isFile() && (kind === 'output' || !info.isDirectory())) {
      const expected = kind === 'output' ? 'a regular file' : 'a regular file or directory';
      throw new Error(`${description} must be ${expected}`);
    }
  }
}
