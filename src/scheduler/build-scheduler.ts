import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { withProjectLock } from '../cache/cache-directory.ts';
import { TaskCache, type CachedTask } from '../cache/task-cache.ts';
import { inspectProjectPath } from '../config/project-path.ts';
import { executeTask, type ExecutionResult } from '../executor/task-executor.ts';
import { BuildPlanner, type PlanReason } from '../planner/build-planner.ts';
import type { BuildConfig, TaskConfig } from '../types/config.ts';

export interface BuildOptions {
  readonly targets?: readonly string[];
  readonly maxParallel?: number;
  readonly signal?: AbortSignal;
}

export type TaskOutcome = { readonly taskId: string } & (
  | { readonly status: 'skipped'; readonly reasons: readonly PlanReason[] }
  | { readonly status: 'executed'; readonly reasons: readonly PlanReason[]; readonly execution: ExecutionResult }
  | {
    readonly status: 'failed'; readonly reasons: readonly PlanReason[];
    readonly message: string; readonly execution?: ExecutionResult | undefined;
  }
  | { readonly status: 'blocked'; readonly blockedBy: readonly string[] }
  | { readonly status: 'cancelled'; readonly execution?: ExecutionResult | undefined }
);

export interface BuildResult {
  readonly tasks: readonly TaskOutcome[];
  readonly cancelled: boolean;
}

interface CompletedTask {
  readonly outcome: TaskOutcome;
  readonly cached?: CachedTask;
}

interface TaskRunner {
  readonly projectRoot: string;
  readonly planner: BuildPlanner;
  readonly cache: TaskCache;
  readonly signal: AbortSignal | undefined;
}

function executionFailure(result: ExecutionResult): string | undefined {
  if (result.error !== undefined) {
    return result.error;
  }
  if (result.signal !== null) {
    return `Command terminated by ${result.signal}`;
  }
  if (result.exitCode !== 0) {
    return `Command exited with code ${result.exitCode}`;
  }
}

async function runTask(
  { projectRoot, planner, cache, signal }: TaskRunner,
  task: TaskConfig,
  prerequisites: readonly CachedTask[],
): Promise<CompletedTask> {
  const taskId = task.id;
  let reasons: readonly PlanReason[] = [];
  let execution: ExecutionResult | undefined;
  try {
    signal?.throwIfAborted();
    const decision = await planner.planTask(taskId, prerequisites);
    signal?.throwIfAborted();
    reasons = decision.reasons;
    if (decision.action === 'skip') {
      return { outcome: { taskId, status: 'skipped', reasons }, cached: decision.result };
    }

    await cache.invalidate(taskId);
    for (const output of task.outputs) {
      signal?.throwIfAborted();
      const info = await inspectProjectPath(projectRoot, output, 'output', taskId);
      if (info) {
        await rm(join(projectRoot, output), { force: true });
      }
    }

    execution = await executeTask(task, { cwd: projectRoot, environment: planner.environmentFor(taskId), signal });
    signal?.throwIfAborted();
    const message = executionFailure(execution);
    if (message !== undefined) {
      return { outcome: { taskId, status: 'failed', reasons, message, execution } };
    }

    const cached = await cache.recordSuccess(task, decision.fingerprint);
    if (signal?.aborted) {
      await cache.invalidate(taskId);
      return { outcome: { taskId, status: 'cancelled', execution } };
    }
    return { outcome: { taskId, status: 'executed', reasons, execution }, cached };
  } catch (error) {
    if (signal?.aborted && error === signal.reason) {
      return { outcome: { taskId, status: 'cancelled', execution } };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { outcome: { taskId, status: 'failed', reasons, message, execution } };
  }
}

async function schedule(
  config: BuildConfig,
  taskIds: readonly string[],
  maxParallel: number,
  signal: AbortSignal | undefined,
): Promise<BuildResult> {
  const { graph, projectRoot } = config;
  const runner = { projectRoot, planner: new BuildPlanner(config), cache: new TaskCache(projectRoot), signal };
  const tasks = new Map(config.tasks.map((task) => [task.id, task]));
  for (const id of taskIds) {
    if (!tasks.has(id)) {
      throw new Error(`Task ${JSON.stringify(id)} is missing from the configuration`);
    }
  }
  const remaining = new Map(taskIds.map((id) => [id, graph.dependenciesOf(id).length]));
  const ready = taskIds.filter((id) => remaining.get(id) === 0);
  const outcomes = new Map<string, TaskOutcome>();
  const successful = new Map<string, CachedTask>();
  const finished: CompletedTask[] = [];
  let active = 0;
  let wake: (() => void) | undefined;
  let readyChanged = true;

  function complete({ outcome, cached }: CompletedTask): void {
    outcomes.set(outcome.taskId, outcome);
    if (cached) {
      successful.set(outcome.taskId, cached);
    }
    for (const dependent of graph.dependentsOf(outcome.taskId)) {
      const count = remaining.get(dependent);
      if (count !== undefined) {
        remaining.set(dependent, count - 1);
        if (count === 1) {
          ready.push(dependent);
          readyChanged = true;
        }
      }
    }
  }

  for (;;) {
    while (!signal?.aborted && ready.length > 0 && active < maxParallel) {
      if (readyChanged) {
        ready.sort().reverse();
        readyChanged = false;
      }
      const taskId = ready.pop()!;
      const dependencies: CachedTask[] = [];
      const blockedBy: string[] = [];
      for (const id of graph.dependenciesOf(taskId)) {
        const result = successful.get(id);
        if (result) {
          dependencies.push(result);
        } else {
          blockedBy.push(id);
        }
      }
      if (blockedBy.length > 0) {
        complete({ outcome: { taskId, status: 'blocked', blockedBy } });
        continue;
      }

      active += 1;
      void runTask(runner, tasks.get(taskId)!, dependencies).then((result) => {
        finished.push(result);
        wake?.();
      });
    }
    if (active === 0) {
      break;
    }
    if (finished.length === 0) {
      const completion = Promise.withResolvers<void>();
      wake = completion.resolve;
      await completion.promise;
      wake = undefined;
    }
    for (const result of finished.splice(0)) {
      active -= 1;
      complete(result);
    }
  }

  return {
    tasks: taskIds.map((taskId) => outcomes.get(taskId) ?? { taskId, status: 'cancelled' }),
    cancelled: signal?.aborted ?? false,
  };
}

export async function runBuild(config: BuildConfig, options: BuildOptions = {}): Promise<BuildResult> {
  const maxParallel = options.maxParallel ?? config.maxParallel;
  if (!Number.isSafeInteger(maxParallel) || maxParallel < 1) {
    throw new Error('maxParallel must be a positive safe integer');
  }
  const taskIds = options.targets === undefined
    ? config.graph.topologicalOrder()
    : config.graph.dependencyClosure(options.targets);
  if (taskIds.length === 0 || options.signal?.aborted) {
    return { tasks: taskIds.map((taskId) => ({ taskId, status: 'cancelled' })), cancelled: options.signal?.aborted ?? false };
  }
  return withProjectLock(config.projectRoot, () => schedule(config, taskIds, maxParallel, options.signal));
}
