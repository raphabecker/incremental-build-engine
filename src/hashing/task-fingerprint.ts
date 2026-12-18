import type { TaskConfig } from '../types/config.ts';
import { fingerprintInputs, hashJson } from './content.ts';

interface FingerprintComponents {
  readonly configurationHash: string;
  readonly inputsHash: string;
  readonly dependenciesHash: string;
  readonly environmentHash: string;
}

export interface TaskFingerprint extends FingerprintComponents {
  readonly key: string;
}

export interface DependencyFingerprint {
  readonly id: string;
  readonly taskKey: string;
  readonly outputsHash: string;
}

function sortedEntries(values: Readonly<NodeJS.ProcessEnv>): [string, string][] {
  const entries: [string, string][] = [];
  for (const name of Object.keys(values).sort()) {
    const value = values[name];
    if (value !== undefined) {
      entries.push([name, value]);
    }
  }
  return entries;
}

export function taskEnvironment(
  overrides: TaskConfig['env'],
  inherited: Readonly<NodeJS.ProcessEnv> = process.env,
  inheritEnv?: TaskConfig['inheritEnv'],
): Record<string, string> {
  const environment = new Map<string, string>();
  const normalizeKey = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;
  // Program lookup and Windows process startup depend on these inherited values.
  const allowed = inheritEnv === undefined ? undefined : new Set([
    ...inheritEnv, 'PATH', ...(process.platform === 'win32' ? ['SystemRoot'] : []),
  ].map(normalizeKey));
  for (const [key, value] of sortedEntries(inherited)) {
    const name = normalizeKey(key);
    if ((!allowed || allowed.has(name)) && !environment.has(name)) {
      environment.set(name, value);
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    environment.set(normalizeKey(key), value);
  }
  return Object.fromEntries(environment);
}

export function assembleFingerprint(components: FingerprintComponents): TaskFingerprint {
  const { configurationHash, inputsHash, dependenciesHash, environmentHash } = components;
  return { ...components, key: hashJson([configurationHash, inputsHash, dependenciesHash, environmentHash]) };
}

export async function fingerprintTask(
  projectRoot: string,
  task: TaskConfig,
  dependencies: readonly DependencyFingerprint[],
  environment: Readonly<NodeJS.ProcessEnv> = taskEnvironment(task.env, undefined, task.inheritEnv),
): Promise<TaskFingerprint> {
  const declaredDependencies = [...task.dependsOn].sort();
  const byId = new Map(dependencies.map((dependency) => [dependency.id, dependency]));
  if (dependencies.length !== declaredDependencies.length) {
    throw new Error(`Task ${JSON.stringify(task.id)} requires a fingerprint for each declared dependency`);
  }
  const results = declaredDependencies.map((id) => {
    const result = byId.get(id);
    if (!result) {
      throw new Error(`Task ${JSON.stringify(task.id)} is missing a fingerprint for dependency ${JSON.stringify(id)}`);
    }
    return [id, result.taskKey, result.outputsHash];
  });

  const configurationHash = hashJson([
    task.id, task.command, task.args, [...task.inputs].sort(), [...task.outputs].sort(),
    declaredDependencies, sortedEntries(task.env),
    ...(task.inheritEnv === undefined ? [] : [[...task.inheritEnv].sort()]),
  ]);
  const inputsHash = hashJson(await fingerprintInputs(projectRoot, task));
  const dependenciesHash = hashJson(results);
  const environmentHash = hashJson([
    projectRoot, process.version, process.platform, process.arch, sortedEntries(environment),
  ]);
  return assembleFingerprint({ configurationHash, inputsHash, dependenciesHash, environmentHash });
}
