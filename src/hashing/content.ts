import { createHash } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectProjectPath, normalizeProjectPath } from '../config/project-path.ts';
import type { TaskConfig } from '../types/config.ts';

export interface FileFingerprint {
  readonly kind: 'file';
  readonly path: string;
  readonly mode: number;
  readonly sha256: string;
}

interface MissingPath {
  readonly kind: 'missing';
  readonly path: string;
}

type OutputFingerprint = FileFingerprint | MissingPath;
type InputFingerprint = OutputFingerprint | { readonly kind: 'directory'; readonly path: string; readonly mode: number };

export function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function hashFile(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function permissionBits(info: Stats): number {
  return info.mode & 0o777;
}

async function fingerprintFile(projectRoot: string, path: string, info: Stats): Promise<FileFingerprint> {
  return { kind: 'file', path, mode: permissionBits(info), sha256: await hashFile(join(projectRoot, path)) };
}

async function collectInput(
  projectRoot: string,
  path: string,
  info: Stats | undefined,
  entries: Map<string, InputFingerprint>,
): Promise<void> {
  if (entries.has(path)) {
    return;
  }
  if (!info) {
    entries.set(path, { kind: 'missing', path });
    return;
  }
  if (info.isFile()) {
    entries.set(path, await fingerprintFile(projectRoot, path, info));
    return;
  }
  if (!info.isDirectory()) {
    throw new Error(`Input ${JSON.stringify(path)} must be a regular file or directory without symbolic links`);
  }

  entries.set(path, { kind: 'directory', path, mode: permissionBits(info) });
  for (const child of (await readdir(join(projectRoot, path))).sort()) {
    const childPath = `${path}/${child}`;
    if (normalizeProjectPath(childPath, `Input ${JSON.stringify(childPath)}`) !== childPath) {
      throw new Error(`Input ${JSON.stringify(childPath)} must have a portable filename`);
    }
    const childInfo = await lstat(join(projectRoot, childPath));
    await collectInput(projectRoot, childPath, childInfo, entries);
  }
}

function comparePaths(left: { path: string }, right: { path: string }): number {
  return left.path < right.path ? -1 : Number(left.path > right.path);
}

export async function fingerprintInputs(projectRoot: string, task: TaskConfig): Promise<readonly InputFingerprint[]> {
  const entries = new Map<string, InputFingerprint>();
  for (const path of [...task.inputs].sort()) {
    const info = await inspectProjectPath(projectRoot, path, 'input', task.id);
    await collectInput(projectRoot, path, info, entries);
  }
  return [...entries.values()].sort(comparePaths);
}

export async function fingerprintOutputs(projectRoot: string, task: TaskConfig): Promise<readonly OutputFingerprint[]> {
  const outputs: OutputFingerprint[] = [];
  for (const path of [...task.outputs].sort()) {
    const info = await inspectProjectPath(projectRoot, path, 'output', task.id);
    outputs.push(info ? await fingerprintFile(projectRoot, path, info) : { kind: 'missing', path });
  }
  return outputs;
}

export function hashOutputs(outputs: readonly OutputFingerprint[]): string {
  return hashJson(outputs.toSorted(comparePaths).map((output) => (
    output.kind === 'file' ? [output.kind, output.path, output.mode, output.sha256] : [output.kind, output.path]
  )));
}
