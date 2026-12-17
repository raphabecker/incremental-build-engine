import { mkdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cacheDirectoryName, hasFileErrorCode, statIfPresent } from '../config/project-path.ts';

export async function cacheDirectoryExists(directory: string): Promise<boolean> {
  const info = await statIfPresent(directory);
  if (info && !info.isDirectory()) {
    throw new Error(`Cache path ${JSON.stringify(directory)} must be a directory without symbolic links`);
  }
  return info !== undefined;
}

export async function ensureCacheDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await cacheDirectoryExists(directory);
}

export async function withProjectLock<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  const directory = join(projectRoot, cacheDirectoryName);
  const lock = join(directory, 'build.lock');
  await ensureCacheDirectory(directory);
  try {
    await mkdir(lock);
  } catch (error) {
    if (hasFileErrorCode(error, 'EEXIST')) {
      throw new Error(`Project is locked at ${JSON.stringify(lock)}. Check for an active build before removing the lock.`, { cause: error });
    }
    throw error;
  }

  try {
    return await operation();
  } finally {
    await rmdir(lock);
  }
}
