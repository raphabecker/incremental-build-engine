import { TaskCache, type CachedTask } from '../cache/task-cache.ts';
import { fingerprintTask, taskEnvironment, type TaskFingerprint } from '../hashing/task-fingerprint.ts';
import type { BuildConfig, TaskConfig } from '../types/config.ts';

const messages = {
  'forced-rebuild': 'A full rebuild was requested',
  'cache-miss': 'No valid successful cache record exists',
  'configuration-changed': 'Task configuration changed',
  'inputs-changed': 'Task inputs changed',
  'dependencies-changed': 'A dependency fingerprint or output changed',
  'environment-changed': 'Task execution environment changed',
  'outputs-missing': 'An expected output is missing',
  'outputs-changed': 'Expected outputs differ from the cached result',
  'up-to-date': 'Task fingerprint and expected outputs match the cached result',
} as const;

type ReasonCode = keyof typeof messages | 'dependencies-pending';

export interface PlanReason {
  readonly code: ReasonCode;
  readonly message: string;
}

interface PlannedTask {
  readonly taskId: string;
  readonly reasons: readonly PlanReason[];
}

export type ReadyDecision = PlannedTask & (
  | { readonly action: 'run'; readonly fingerprint: TaskFingerprint }
  | { readonly action: 'skip'; readonly result: CachedTask }
);

export type BuildDecision = ReadyDecision | (PlannedTask & {
  readonly action: 'defer';
  readonly waitingFor: readonly string[];
});

const fingerprintReasons = [
  ['configurationHash', 'configuration-changed'],
  ['inputsHash', 'inputs-changed'],
  ['dependenciesHash', 'dependencies-changed'],
  ['environmentHash', 'environment-changed'],
] as const;

function reason(code: keyof typeof messages): PlanReason {
  return { code, message: messages[code] };
}

export class BuildPlanner {
  readonly #config: BuildConfig;
  readonly #tasks: ReadonlyMap<string, TaskConfig>;
  readonly #cache: TaskCache;
  readonly #inheritedEnvironment: Readonly<NodeJS.ProcessEnv>;

  constructor(config: BuildConfig, inheritedEnvironment: Readonly<NodeJS.ProcessEnv> = process.env) {
    this.#config = config;
    this.#tasks = new Map(config.tasks.map((task) => [task.id, task]));
    this.#cache = new TaskCache(config.projectRoot);
    this.#inheritedEnvironment = { ...inheritedEnvironment };
  }

  #task(taskId: string): TaskConfig {
    const task = this.#tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown task ${JSON.stringify(taskId)}`);
    }
    return task;
  }

  environmentFor(taskId: string): Record<string, string> {
    const task = this.#task(taskId);
    return taskEnvironment(task.env, this.#inheritedEnvironment, task.inheritEnv);
  }

  async plan(targets?: readonly string[]): Promise<readonly BuildDecision[]> {
    const graph = this.#config.graph;
    const taskIds = targets === undefined ? graph.topologicalOrder() : graph.dependencyClosure(targets);
    const reusable = new Map<string, CachedTask>();
    const decisions: BuildDecision[] = [];

    for (const taskId of taskIds) {
      const waitingFor: string[] = [];
      const dependencies: CachedTask[] = [];
      for (const id of graph.dependenciesOf(taskId)) {
        const result = reusable.get(id);
        if (result) {
          dependencies.push(result);
        } else {
          waitingFor.push(id);
        }
      }
      if (waitingFor.length > 0) {
        decisions.push({
          taskId,
          action: 'defer',
          waitingFor,
          reasons: [{ code: 'dependencies-pending', message: `Waiting for dependency results from ${waitingFor.map((id) => JSON.stringify(id)).join(', ')}` }],
        });
        continue;
      }

      const decision = await this.planTask(taskId, dependencies);
      if (decision.action === 'skip') {
        reusable.set(taskId, decision.result);
      }
      decisions.push(decision);
    }

    return decisions;
  }

  /** Evaluate a task using the successful results from its direct prerequisites. */
  async planTask(taskId: string, dependencies: readonly CachedTask[], force = false): Promise<ReadyDecision> {
    const task = this.#task(taskId);
    const results = dependencies.map((dependency) => ({
      id: dependency.taskId, taskKey: dependency.fingerprint.key, outputsHash: dependency.outputsHash,
    }));
    const fingerprint = await fingerprintTask(this.#config.projectRoot, task, results, this.environmentFor(taskId));
    if (force) {
      return { taskId, action: 'run', fingerprint, reasons: [reason('forced-rebuild')] };
    }
    const cached = await this.#cache.read(taskId);
    if (!cached) {
      return { taskId, action: 'run', fingerprint, reasons: [reason('cache-miss')] };
    }

    const changes = fingerprintReasons
      .filter(([field]) => cached.fingerprint[field] !== fingerprint[field])
      .map(([, code]) => reason(code));
    if (changes.length > 0) {
      return { taskId, action: 'run', fingerprint, reasons: changes };
    }

    const status = await this.#cache.outputStatus(task, cached);
    if (status === 'verified') {
      return { taskId, action: 'skip', result: cached, reasons: [reason('up-to-date')] };
    }
    return { taskId, action: 'run', fingerprint, reasons: [reason(status === 'missing' ? 'outputs-missing' : 'outputs-changed')] };
  }
}
