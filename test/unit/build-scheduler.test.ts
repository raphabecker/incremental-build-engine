import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { TaskCache } from '../../src/cache/task-cache.ts';
import { loadConfig } from '../../src/config/load-config.ts';
import { runBuild, type BuildResult } from '../../src/scheduler/build-scheduler.ts';
import type { TaskConfig } from '../../src/types/config.ts';

function nodeTask(id: string, script: string, fields: Partial<Pick<TaskConfig, 'inputs' | 'outputs' | 'dependsOn'>> = {}) {
  return { id, command: process.execPath, args: ['-e', script], ...fields };
}

async function project(t: TestContext, tasks: readonly ReturnType<typeof nodeTask>[], maxParallel = 1) {
  const root = await mkdtemp(join(tmpdir(), 'ibe-scheduler-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'build.json');
  await writeFile(file, JSON.stringify({ tasks, maxParallel }));
  const config = await loadConfig(file);
  return { root, config, cache: new TaskCache(config.projectRoot) };
}

function gatedTask(id: string) {
  return nodeTask(id, `
    const fs = require('node:fs');
    fs.writeFileSync('${id}.started', 'started');
    const timer = setInterval(() => {
      if (fs.existsSync('${id}.gate')) {
        fs.writeFileSync('${id}.out', '${id}');
        clearInterval(timer);
      }
    }, 10);
  `, { outputs: [`${id}.started`, `${id}.out`] });
}

async function waitForFiles(root: string, files: readonly string[]): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (files.some((file) => !existsSync(join(root, file)))) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${files.join(', ')}`);
    await setTimeout(15);
  }
}

function statuses(result: BuildResult) {
  return result.tasks.map(({ taskId, status }) => [taskId, status]);
}

test('dispatches ready tasks in task ID order up to the limit and waits for every prerequisite', async (t) => {
  const merge = nodeTask('merge', `
    const fs = require('node:fs');
    const result = ['a', 'b', 'c'].map((id) => fs.readFileSync(id + '.out', 'utf8')).join('');
    fs.writeFileSync('merge.out', result);
  `, { inputs: ['a.out', 'b.out', 'c.out'], outputs: ['merge.out'], dependsOn: ['c', 'a', 'b'] });
  const { config, root } = await project(t, [merge, gatedTask('c'), gatedTask('b'), gatedTask('a')]);
  const control = new AbortController();
  const build = runBuild(config, { maxParallel: 2, signal: control.signal });

  try {
    await waitForFiles(root, ['a.started', 'b.started']);
    assert.equal(existsSync(join(root, 'c.started')), false);
    assert.equal(existsSync(join(root, 'merge.out')), false);
    await assert.rejects(runBuild(config), /Project is locked/u);

    await writeFile(join(root, 'a.gate'), 'go');
    await waitForFiles(root, ['c.started']);
    assert.equal(existsSync(join(root, 'b.out')), false);
    assert.equal(existsSync(join(root, 'merge.out')), false);
    await writeFile(join(root, 'b.gate'), 'go');
    await writeFile(join(root, 'c.gate'), 'go');

    assert.deepEqual(statuses(await build), [['a', 'executed'], ['b', 'executed'], ['c', 'executed'], ['merge', 'executed']]);
    assert.equal(await readFile(join(root, 'merge.out'), 'utf8'), 'abc');
    assert.ok((await runBuild(config)).tasks.every(({ status }) => status === 'skipped'));
  } finally {
    control.abort();
    await build;
  }
});

test('blocks dependents of a failed task while independent work finishes', async (t) => {
  const { config, root, cache } = await project(t, [
    nodeTask('fail', `require('node:fs').writeFileSync('partial.out', 'partial'); process.stderr.write('failure'); process.exitCode = 9;`, {
      outputs: ['partial.out'],
    }),
    nodeTask('middle', `require('node:fs').writeFileSync('middle.out', 'unexpected');`, { outputs: ['middle.out'], dependsOn: ['fail'] }),
    nodeTask('after', `throw new Error('unexpected invocation');`, { dependsOn: ['middle'] }),
    nodeTask('independent', `require('node:fs').writeFileSync('independent.out', 'ok');`, { outputs: ['independent.out'] }),
  ], 2);

  const result = await runBuild(config);
  assert.equal(result.cancelled, false);
  assert.deepEqual(statuses(result), [['fail', 'failed'], ['middle', 'blocked'], ['after', 'blocked'], ['independent', 'executed']]);
  const [failed, middle, after] = result.tasks;
  assert.equal(failed?.status, 'failed');
  assert.equal(failed.execution?.exitCode, 9);
  assert.equal(failed.execution?.stderr, 'failure');
  assert.equal(middle?.status, 'blocked');
  assert.deepEqual(middle.blockedBy, ['fail']);
  assert.equal(after?.status, 'blocked');
  assert.deepEqual(after.blockedBy, ['middle']);
  assert.equal(existsSync(join(root, 'middle.out')), false);
  assert.equal(await cache.read('fail'), undefined);
  assert.ok(await cache.read('independent'));
});

test('invalidates a previous success and rejects a command that omits its output', async (t) => {
  const { config, root, cache } = await project(t, [nodeTask('generate', `
    const fs = require('node:fs');
    if (fs.readFileSync('mode', 'utf8') === 'write') fs.writeFileSync('result.out', 'generated');
  `, { inputs: ['mode'], outputs: ['result.out'] })]);
  const mode = join(root, 'mode');
  await writeFile(mode, 'write');
  assert.deepEqual(statuses(await runBuild(config)), [['generate', 'executed']]);
  assert.ok(await cache.read('generate'));

  await writeFile(mode, 'omit');
  const [failed] = (await runBuild(config)).tasks;
  assert.equal(failed?.status, 'failed');
  assert.equal(failed.execution?.exitCode, 0);
  assert.match(failed.message, /missing expected output "result\.out"/u);
  assert.equal(await cache.read('generate'), undefined);
  assert.equal(existsSync(join(root, 'result.out')), false);

  await writeFile(mode, 'write');
  assert.deepEqual(statuses(await runBuild(config)), [['generate', 'executed']]);
});

test('cancels an active child and queued work, then releases the project lock', async (t) => {
  const { config, root, cache } = await project(t, [
    nodeTask('a-long', `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      fs.writeFileSync('long.started', 'started');
      setInterval(() => {}, 100);
    `, { outputs: ['long.started'] }),
    nodeTask('b-queued', `require('node:fs').writeFileSync('queued.out', 'unexpected');`, { outputs: ['queued.out'] }),
    nodeTask('c-dependent', `throw new Error('unexpected invocation');`, { dependsOn: ['a-long'] }),
  ]);
  const control = new AbortController();
  const build = runBuild(config, { signal: control.signal });

  try {
    await waitForFiles(root, ['long.started']);
    control.abort();
    const result = await build;
    assert.equal(result.cancelled, true);
    assert.equal(result.tasks.length, 3);
    assert.ok(result.tasks.every(({ status }) => status === 'cancelled'));
    const active = result.tasks.find(({ taskId }) => taskId === 'a-long');
    assert.equal(active?.status, 'cancelled');
    assert.equal(active.execution?.cancelled, true);
    if (process.platform !== 'win32') {
      assert.equal(active.execution?.signal, 'SIGKILL');
    }
    assert.equal(existsSync(join(root, 'queued.out')), false);
    assert.equal(await cache.read('a-long'), undefined);
    assert.deepEqual(statuses(await runBuild(config, { targets: ['b-queued'] })), [['b-queued', 'executed']]);
  } finally {
    control.abort();
    await build;
  }
});

test('validates concurrency and returns cancelled for a pre-aborted selection', async (t) => {
  const { config, root } = await project(t, [nodeTask('build', `throw new Error('unexpected invocation');`)]);
  await assert.rejects(runBuild(config, { maxParallel: 0 }), /positive safe integer/u);
  const result = await runBuild(config, { signal: AbortSignal.abort() });
  assert.deepEqual(result, { tasks: [{ taskId: 'build', status: 'cancelled' }], cancelled: true });
  assert.equal(existsSync(join(root, '.incremental-build')), false);
});
