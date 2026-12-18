#!/usr/bin/env node
import { withProjectLock } from '../cache/cache-directory.ts';
import { TaskCache } from '../cache/task-cache.ts';
import { loadConfig } from '../config/load-config.ts';
import type { ExecutionResult } from '../executor/task-executor.ts';
import { removeTaskOutputs } from '../executor/task-outputs.ts';
import { BuildPlanner, type BuildDecision, type PlanReason } from '../planner/build-planner.ts';
import { runBuild, type BuildOptions, type BuildResult, type TaskOutcome } from '../scheduler/build-scheduler.ts';
import type { BuildConfig } from '../types/config.ts';
import { version } from '../version.ts';
import { parseInvocation, usage } from './arguments.ts';

function printReasons(reasons: readonly PlanReason[]): string {
  return reasons.map(({ message }) => message).join(' / ');
}

function printPlan(decisions: readonly BuildDecision[], status: boolean): void {
  const labels = status
    ? { run: 'DIRTY', skip: 'UP-TO-DATE', defer: 'PENDING' }
    : { run: 'RUN', skip: 'SKIP', defer: 'WAIT' };
  for (const decision of decisions) {
    console.log(`${labels[decision.action].padEnd(11)} ${decision.taskId} (${printReasons(decision.reasons)})`);
  }
}

function printExecution(execution: ExecutionResult | undefined): void {
  if (!execution) return;
  for (const [stream, text] of [[process.stdout, execution.stdout], [process.stderr, execution.stderr]] as const) {
    if (text) stream.write(text.endsWith('\n') ? text : `${text}\n`);
  }
}

function printOutcome(outcome: TaskOutcome): void {
  const { taskId, status } = outcome;
  switch (status) {
    case 'executed':
      console.log(`EXECUTED  ${taskId} (${outcome.execution.durationMs.toFixed(0)} ms, ${printReasons(outcome.reasons)})`);
      printExecution(outcome.execution);
      break;
    case 'skipped':
      console.log(`SKIPPED   ${taskId} (${printReasons(outcome.reasons)})`);
      break;
    case 'failed':
      console.log(`FAILED    ${taskId} (${outcome.message})`);
      printExecution(outcome.execution);
      break;
    case 'blocked':
      console.log(`BLOCKED   ${taskId} (blocked by ${outcome.blockedBy.join(', ')})`);
      break;
    case 'cancelled':
      console.log(`CANCELLED ${taskId}`);
      printExecution(outcome.execution);
      break;
  }
}

function printBuild(result: BuildResult): void {
  for (const outcome of result.tasks) printOutcome(outcome);
  const states = ['executed', 'skipped', 'failed', 'blocked', 'cancelled'] as const;
  const counts = states.map((state) => `${result.tasks.filter(({ status }) => status === state).length} ${state}`);
  console.log(`Build summary (${counts.join(', ')})`);
}

async function build(config: BuildConfig, options: BuildOptions): Promise<number> {
  const controller = new AbortController();
  let interruptionCode = 130;
  function interrupt(code: number): void {
    if (!controller.signal.aborted) {
      interruptionCode = code;
      controller.abort();
    }
  }
  const onInterrupt = () => interrupt(130);
  const onTerminate = () => interrupt(143);
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    const result = await runBuild(config, { ...options, signal: controller.signal });
    printBuild(result);
    if (result.cancelled) return interruptionCode;
    return result.tasks.some(({ status }) => status === 'failed' || status === 'blocked') ? 1 : 0;
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
  }
}

async function clean(config: BuildConfig, targets: readonly string[] | undefined): Promise<void> {
  const ids = targets === undefined ? config.graph.topologicalOrder() : targets;
  const selected = new Set(ids);
  for (const id of selected) config.graph.dependenciesOf(id);
  const tasks = config.tasks.filter(({ id }) => selected.has(id));
  await withProjectLock(config.projectRoot, async () => {
    const cache = new TaskCache(config.projectRoot);
    if (targets === undefined) {
      await cache.clear();
    }
    for (const task of tasks) {
      if (targets !== undefined) {
        await cache.invalidate(task.id);
      }
      const removed = await removeTaskOutputs(config.projectRoot, task);
      console.log(`CLEANED   ${task.id} (${removed} output files removed)`);
    }
  });
}

function printGraph(config: BuildConfig, targets: readonly string[] | undefined): void {
  const { graph } = config;
  const ids = targets === undefined ? graph.topologicalOrder() : graph.dependencyClosure(targets);
  for (const id of ids) {
    const dependencies = graph.dependenciesOf(id);
    console.log(dependencies.length === 0 ? id : `${id} <- ${dependencies.join(', ')}`);
  }
}

async function main(args: readonly string[]): Promise<number> {
  const invocation = parseInvocation(args);
  if (invocation.command === 'help') {
    console.log(usage.trimEnd());
    return 0;
  }
  if (invocation.command === 'version') {
    console.log(version);
    return 0;
  }

  const config = await loadConfig(invocation.config);
  const { command, targets, maxParallel, force } = invocation;
  switch (command) {
    case 'build':
      return build(config, {
        force,
        ...(targets === undefined ? {} : { targets }),
        ...(maxParallel === undefined ? {} : { maxParallel }),
      });
    case 'plan':
    case 'status':
      printPlan(await new BuildPlanner(config).plan(targets), command === 'status');
      break;
    case 'clean':
      await clean(config, targets);
      break;
    case 'graph':
      printGraph(config, targets);
      break;
  }
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
