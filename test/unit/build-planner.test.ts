import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { TaskCache, type CachedTask } from '../../src/cache/task-cache.ts';
import { loadConfig } from '../../src/config/load-config.ts';
import { BuildPlanner, type BuildDecision } from '../../src/planner/build-planner.ts';

const definitions = [
  { id: 'release', command: 'node', dependsOn: ['bundle'], outputs: ['dist/release.txt'] },
  { id: 'styles', command: 'node', inputs: ['src/site.css'], outputs: ['dist/site.css'] },
  {
    id: 'bundle', command: 'node', dependsOn: ['styles', 'script'],
    inputs: ['dist/site.css', 'dist/main.js'], outputs: ['dist/bundle.js'],
  },
  { id: 'script', command: 'node', inputs: ['src/js'], outputs: ['dist/main.js'] },
  { id: 'check', command: 'node', inputs: ['src/check.txt'] },
];

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ibe-planner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src', 'js'), { recursive: true });
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'src', 'js', 'main.js'), 'source');
  await writeFile(join(root, 'src', 'site.css'), 'styles');
  const filename = join(root, 'build.json');
  await writeFile(filename, JSON.stringify({ tasks: definitions }));
  const config = await loadConfig(filename);
  const cache = new TaskCache(config.projectRoot);
  const planner = new BuildPlanner(config, {});
  const tasks = new Map(config.tasks.map((task) => [task.id, task]));

  async function finish(taskId: string, dependencies: readonly CachedTask[], content = taskId): Promise<CachedTask> {
    const task = tasks.get(taskId);
    assert.ok(task);
    const decision = await planner.planTask(taskId, dependencies);
    assert.equal(decision.action, 'run');
    for (const output of task.outputs) {
      await writeFile(join(root, output), content);
    }
    return cache.recordSuccess(task, decision.fingerprint);
  }

  async function populateCache() {
    const script = await finish('script', []);
    const styles = await finish('styles', []);
    const bundle = await finish('bundle', [script, styles]);
    const release = await finish('release', [bundle]);
    await finish('check', []);
    return { script, styles, bundle, release };
  }

  return { root, filename, config, cache, planner, finish, populateCache };
}

function summary(plan: readonly BuildDecision[]) {
  return plan.map(({ taskId, action, reasons }) => [taskId, action, ...reasons.map(({ code }) => code)]);
}

test('plans a cold build in dependency order without writing cache records', async (t) => {
  const { planner, cache } = await project(t);
  const plan = await planner.plan();

  assert.deepEqual(summary(plan), [
    ['script', 'run', 'cache-miss'],
    ['styles', 'run', 'cache-miss'],
    ['bundle', 'defer', 'dependencies-pending'],
    ['check', 'run', 'cache-miss'],
    ['release', 'defer', 'dependencies-pending'],
  ]);
  const bundle = plan.find((decision) => decision.taskId === 'bundle');
  assert.equal(bundle?.action, 'defer');
  assert.deepEqual(bundle.waitingFor, ['script', 'styles']);
  assert.match(bundle.reasons[0]?.message ?? '', /"script", "styles"/u);
  assert.equal(await cache.read('script'), undefined);
});

test('skips a fully cached build and limits a selected build to its prerequisite closure', async (t) => {
  const { planner, populateCache } = await project(t);
  await populateCache();

  const full = await planner.plan();
  assert.equal(full.length, definitions.length);
  assert.ok(full.every(({ action, reasons }) => action === 'skip' && reasons[0]?.code === 'up-to-date'));
  const selected = await planner.plan(['release', 'bundle', 'release']);
  assert.deepEqual(selected.map(({ taskId }) => taskId), ['script', 'styles', 'bundle', 'release']);
  assert.deepEqual(selected, await planner.plan(['bundle', 'release']));
  assert.deepEqual(await planner.plan([]), []);
  await assert.rejects(planner.plan(['unknown']), /Unknown task "unknown"/u);
});

test('propagates additions, edits and deletions while reusing independent tasks', async (t) => {
  const { root, planner, finish, populateCache } = await project(t);
  await populateCache();
  const file = join(root, 'src', 'js', 'extra.js');
  const changes = [() => writeFile(file, 'one'), () => writeFile(file, 'two'), () => rm(file)];

  for (const change of changes) {
    await change();
    assert.deepEqual(summary(await planner.plan()), [
      ['script', 'run', 'inputs-changed'],
      ['styles', 'skip', 'up-to-date'],
      ['bundle', 'defer', 'dependencies-pending'],
      ['check', 'skip', 'up-to-date'],
      ['release', 'defer', 'dependencies-pending'],
    ]);
    await finish('script', []);
  }
});

test('re-evaluates a join only with all successful results and propagates changed task keys', async (t) => {
  const { root, planner, finish, populateCache } = await project(t);
  const { styles } = await populateCache();
  await writeFile(join(root, 'src', 'js', 'main.js'), 'edited source');
  const newScript = await finish('script', []);

  await assert.rejects(planner.planTask('bundle', [newScript]), /each declared dependency/u);
  const bundle = await planner.planTask('bundle', [styles, newScript]);
  assert.deepEqual(summary([bundle]), [['bundle', 'run', 'dependencies-changed']]);

  const newBundle = await finish('bundle', [newScript, styles]);
  assert.deepEqual(summary([await planner.planTask('release', [newBundle])]), [['release', 'run', 'dependencies-changed']]);
});

test('defers dependents of missing or changed outputs and reuses them after an identical repair', async (t) => {
  const { root, planner, finish, populateCache } = await project(t);
  const { script, styles } = await populateCache();
  const output = join(root, 'dist', 'main.js');
  await writeFile(output, 'external edit');
  assert.deepEqual(summary(await planner.plan(['bundle'])), [
    ['script', 'run', 'outputs-changed'],
    ['styles', 'skip', 'up-to-date'],
    ['bundle', 'defer', 'dependencies-pending'],
  ]);
  await rm(output);
  assert.deepEqual(summary(await planner.plan(['script'])), [['script', 'run', 'outputs-missing']]);

  const repaired = await finish('script', []);
  assert.equal(repaired.fingerprint.key, script.fingerprint.key);
  assert.equal(repaired.outputsHash, script.outputsHash);
  assert.deepEqual(summary([await planner.planTask('bundle', [repaired, styles])]), [['bundle', 'skip', 'up-to-date']]);
  assert.ok((await planner.plan()).every(({ action }) => action === 'skip'));
});

test('rebuilds a dependent when a repaired prerequisite produces different bytes under the same key', async (t) => {
  const { root, planner, finish, populateCache } = await project(t);
  const { script, styles } = await populateCache();
  await rm(join(root, 'dist', 'main.js'));
  const repaired = await finish('script', [], 'different result');

  assert.equal(repaired.fingerprint.key, script.fingerprint.key);
  assert.notEqual(repaired.outputsHash, script.outputsHash);
  assert.deepEqual(summary([await planner.planTask('bundle', [repaired, styles])]), [
    ['bundle', 'run', 'inputs-changed', 'dependencies-changed'],
  ]);
});

test('explains task configuration, environment and lost cache records separately', async (t) => {
  const { filename, config, planner, cache, populateCache } = await project(t);
  await populateCache();
  await writeFile(filename, JSON.stringify({ tasks: definitions.map((task) => (
    task.id === 'script' ? { ...task, args: ['--release'] } : task
  )) }));
  const changed = new BuildPlanner(await loadConfig(filename), {});
  const environment = new BuildPlanner(config, { MODE: 'release' });

  assert.deepEqual(summary(await changed.plan(['script'])), [['script', 'run', 'configuration-changed']]);
  assert.deepEqual(summary(await environment.plan(['script'])), [['script', 'run', 'environment-changed']]);
  await cache.invalidate('script');
  assert.deepEqual(summary(await planner.plan(['script'])), [['script', 'run', 'cache-miss']]);
});
