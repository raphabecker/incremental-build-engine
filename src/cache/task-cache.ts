import { randomUUID } from 'node:crypto';
import { open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  cacheDirectoryName,
  hasFileErrorCode,
  normalizeProjectPath,
  statIfPresent,
} from '../config/project-path.ts';
import { fingerprintOutputs, hashJson, hashOutputs, type FileFingerprint } from '../hashing/content.ts';
import { assembleFingerprint, type TaskFingerprint } from '../hashing/task-fingerprint.ts';
import type { TaskConfig } from '../types/config.ts';
import { cacheDirectoryExists, ensureCacheDirectory } from './cache-directory.ts';

const schemaVersion = 1;

export interface CachedTask {
  readonly version: typeof schemaVersion;
  readonly taskId: string;
  readonly fingerprint: TaskFingerprint;
  readonly outputs: readonly FileFingerprint[];
  readonly outputsHash: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function decodeFingerprint(value: unknown): TaskFingerprint | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { key, configurationHash, inputsHash, dependenciesHash, environmentHash } = value;
  if (!isDigest(key) || !isDigest(configurationHash) || !isDigest(inputsHash)
    || !isDigest(dependenciesHash) || !isDigest(environmentHash)) {
    return undefined;
  }
  const fingerprint = assembleFingerprint({ configurationHash, inputsHash, dependenciesHash, environmentHash });
  return fingerprint.key === key ? fingerprint : undefined;
}

function decodeOutput(value: unknown): FileFingerprint | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { kind, path, mode, sha256 } = value;
  if (kind !== 'file' || typeof path !== 'string' || !isDigest(sha256)
    || typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
    return undefined;
  }
  try {
    if (normalizeProjectPath(path, 'Cached output path') === path) {
      return { kind, path, mode, sha256 };
    }
  } catch {
    return undefined;
  }
}

function decodeEntry(value: unknown, taskId: string): CachedTask | undefined {
  if (!isObject(value) || value.version !== schemaVersion || value.taskId !== taskId
    || !Array.isArray(value.outputs) || !isDigest(value.outputsHash)) {
    return undefined;
  }

  const fingerprint = decodeFingerprint(value.fingerprint);
  if (!fingerprint) {
    return undefined;
  }
  const outputs: FileFingerprint[] = [];
  let previousPath = '';
  for (const item of value.outputs) {
    const output = decodeOutput(item);
    if (!output || output.path <= previousPath) {
      return undefined;
    }
    previousPath = output.path;
    outputs.push(output);
  }
  if (hashOutputs(outputs) !== value.outputsHash) {
    return undefined;
  }
  return { version: schemaVersion, taskId, fingerprint, outputs, outputsHash: value.outputsHash };
}

export class TaskCache {
  readonly #projectRoot: string;
  readonly #directory: string;

  constructor(projectRoot: string) {
    this.#projectRoot = projectRoot;
    this.#directory = join(projectRoot, cacheDirectoryName);
  }

  #entryPath(taskId: string): string {
    return join(this.#directory, `${hashJson(taskId)}.json`);
  }

  async read(taskId: string): Promise<CachedTask | undefined> {
    if (!await cacheDirectoryExists(this.#directory)) {
      return undefined;
    }
    const filename = this.#entryPath(taskId);
    if (!(await statIfPresent(filename))?.isFile()) {
      return undefined;
    }
    try {
      const data: unknown = JSON.parse(await readFile(filename, 'utf8'));
      return decodeEntry(data, taskId);
    } catch (error) {
      if (error instanceof SyntaxError || hasFileErrorCode(error, 'ENOENT')) {
        return undefined;
      }
      throw error;
    }
  }

  async verifyOutputs(task: TaskConfig, entry: CachedTask): Promise<boolean> {
    return await this.outputStatus(task, entry) === 'verified';
  }

  async outputStatus(task: TaskConfig, entry: CachedTask): Promise<'verified' | 'missing' | 'changed'> {
    if (entry.taskId !== task.id) {
      return 'changed';
    }
    const outputs = await fingerprintOutputs(this.#projectRoot, task);
    if (outputs.some((output) => output.kind === 'missing')) {
      return 'missing';
    }
    return hashOutputs(outputs) === entry.outputsHash ? 'verified' : 'changed';
  }

  async invalidate(taskId: string): Promise<void> {
    if (await cacheDirectoryExists(this.#directory)) {
      await rm(this.#entryPath(taskId), { force: true });
    }
  }

  /** Clear task records and temporary cache files while the project lock is held. */
  async clear(): Promise<void> {
    if (!await cacheDirectoryExists(this.#directory)) {
      return;
    }
    const metadataFile = /^(?:[a-f0-9]{64}\.json|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp)$/u;
    for (const entry of await readdir(this.#directory, { withFileTypes: true })) {
      if (metadataFile.test(entry.name) && (entry.isFile() || entry.isSymbolicLink())) {
        await rm(join(this.#directory, entry.name), { force: true });
      }
    }
  }

  /** Call after the task exits successfully and finishes writing its outputs. */
  async recordSuccess(task: TaskConfig, fingerprint: TaskFingerprint): Promise<CachedTask> {
    const validFingerprint = decodeFingerprint(fingerprint);
    if (!validFingerprint) {
      throw new Error(`Task ${JSON.stringify(task.id)} has an invalid fingerprint`);
    }
    const outputs: FileFingerprint[] = [];
    for (const output of await fingerprintOutputs(this.#projectRoot, task)) {
      if (output.kind === 'missing') {
        throw new Error(`Task ${JSON.stringify(task.id)} is missing expected output ${JSON.stringify(output.path)}`);
      }
      outputs.push(output);
    }
    const entry: CachedTask = {
      version: schemaVersion,
      taskId: task.id,
      fingerprint: validFingerprint,
      outputs,
      outputsHash: hashOutputs(outputs),
    };
    await ensureCacheDirectory(this.#directory);

    const temporary = join(this.#directory, `${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx');
    try {
      try {
        await file.writeFile(`${JSON.stringify(entry)}\n`);
      } finally {
        await file.close();
      }
      await rename(temporary, this.#entryPath(task.id));
    } finally {
      await rm(temporary, { force: true });
    }
    return entry;
  }
}
