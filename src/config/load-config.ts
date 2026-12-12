import { readFile, realpath } from 'node:fs/promises';
import { dirname, posix, resolve } from 'node:path';
import type { BuildConfig, TaskConfig } from '../types/config.ts';
import {
  containsPath,
  normalizeProjectPath,
  pathCollisionKey,
  validateExistingProjectPath,
} from './project-path.ts';

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function checkFields(value: Record<string, unknown>, field: string, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`${field} contains unknown field ${JSON.stringify(key)}`);
    }
  }
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error(`${field} must be a string without NUL characters`);
  }
  return value;
}

function textList(value: unknown, field: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array of strings`);
  }
  return value.map((entry, index) => text(entry, `${field}[${index}]`));
}

function checkUnique(values: readonly string[], field: string, keyOf = (value: string) => value): void {
  const keys = new Set<string>();
  for (const value of values) {
    const key = keyOf(value);
    if (keys.has(key)) {
      throw new Error(`${field} contains duplicate value ${JSON.stringify(value)}`);
    }
    keys.add(key);
  }
}

function pathList(value: unknown, field: string, kind: 'input' | 'output'): string[] {
  const paths = textList(value, field).map((path, index) => {
    const item = `${field}[${index}]`;
    if (path.trim().length === 0) {
      throw new Error(`${item} must be a non-empty path`);
    }
    if (kind === 'output' && /[\\/]$/u.test(path)) {
      throw new Error(`${item} must name a file and may not end with a path separator`);
    }
    return normalizeProjectPath(path, item);
  });
  checkUnique(paths, field, pathCollisionKey);
  return paths;
}

function environment(value: unknown, field: string): Readonly<Record<string, string>> {
  if (value === undefined) {
    return {};
  }
  const entries = Object.entries(record(value, field));
  checkUnique(entries.map(([key]) => key), field, (key) => key.toLowerCase());
  return Object.fromEntries(entries.map(([key, entry]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      throw new Error(`${field} contains invalid environment variable name ${JSON.stringify(key)}`);
    }
    return [key, text(entry, `${field}.${key}`)];
  }));
}

function readTask(value: unknown, index: number): TaskConfig {
  const field = `tasks[${index}]`;
  const task = record(value, field);
  checkFields(task, field, ['id', 'command', 'args', 'inputs', 'outputs', 'dependsOn', 'env']);
  const id = text(task.id, `${field}.id`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(id)) {
    throw new Error(`${field}.id must start with a letter or digit and contain only letters, digits, dots, underscores, or hyphens`);
  }
  const command = text(task.command, `${field}.command`);
  if (command.trim().length === 0) {
    throw new Error(`${field}.command must be non-empty`);
  }
  const dependsOn = textList(task.dependsOn, `${field}.dependsOn`);
  checkUnique(dependsOn, `${field}.dependsOn`);

  return {
    id,
    command,
    args: textList(task.args, `${field}.args`),
    inputs: pathList(task.inputs, `${field}.inputs`, 'input'),
    outputs: pathList(task.outputs, `${field}.outputs`, 'output'),
    dependsOn,
    env: environment(task.env, `${field}.env`),
  };
}

function validateDependencies(tasks: readonly TaskConfig[]): void {
  const ids = new Set<string>();
  for (const { id } of tasks) {
    if (ids.has(id)) {
      throw new Error(`Duplicate task ID ${JSON.stringify(id)}`);
    }
    ids.add(id);
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) {
        throw new Error(`Task ${JSON.stringify(task.id)} depends on unknown task ${JSON.stringify(dependency)}`);
      }
    }
  }
}

function validateOutputs(tasks: readonly TaskConfig[]): void {
  const owners = new Map<string, string>();
  for (const task of tasks) {
    const inputs = task.inputs.map(pathCollisionKey);
    for (const output of task.outputs) {
      const key = pathCollisionKey(output);
      const description = `Task ${JSON.stringify(task.id)} output ${JSON.stringify(output)}`;
      const existing = owners.get(key);
      if (existing) {
        throw new Error(`${description} has conflicting ownership with ${existing}`);
      }
      if (inputs.some((input) => containsPath(input, key) || containsPath(key, input))) {
        throw new Error(`${description} overlaps an input of the same task`);
      }
      owners.set(key, description);
    }
  }

  for (const [key, description] of owners) {
    for (let parent = posix.dirname(key); parent !== '.'; parent = posix.dirname(parent)) {
      const existing = owners.get(parent);
      if (existing) {
        throw new Error(`${description} is nested inside ${existing}`);
      }
    }
  }
}

function parseConfig(contents: string, projectRoot: string): BuildConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.replace(/^\uFEFF/u, ''));
  } catch (error) {
    throw new Error(`Invalid JSON (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }

  const config = record(parsed, 'Configuration');
  checkFields(config, 'Configuration', ['tasks', 'maxParallel']);
  const maxParallel = config.maxParallel === undefined ? 1 : config.maxParallel;
  if (typeof maxParallel !== 'number' || !Number.isSafeInteger(maxParallel) || maxParallel < 1) {
    throw new Error('maxParallel must be a positive safe integer');
  }
  if (!Array.isArray(config.tasks) || config.tasks.length === 0) {
    throw new Error('tasks must be a non-empty array');
  }

  const tasks = config.tasks.map(readTask);
  validateDependencies(tasks);
  validateOutputs(tasks);
  return { projectRoot, maxParallel, tasks };
}

export async function loadConfig(configPath: string): Promise<BuildConfig> {
  const absolutePath = resolve(configPath);
  try {
    const contents = await readFile(absolutePath, 'utf8');
    const projectRoot = await realpath(dirname(absolutePath));
    const config = parseConfig(contents, projectRoot);

    for (const task of config.tasks) {
      for (const input of task.inputs) {
        await validateExistingProjectPath(projectRoot, input, 'input', task.id);
      }
      for (const output of task.outputs) {
        await validateExistingProjectPath(projectRoot, output, 'output', task.id);
      }
    }

    return config;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to load configuration ${JSON.stringify(absolutePath)}\n${message}`, { cause: error });
  }
}
