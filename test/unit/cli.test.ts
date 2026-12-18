import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { version } from '../../src/version.ts';

const cli = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));

function invoke(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.error, undefined);
  return result;
}

function success(cwd: string, ...args: string[]): string {
  const result = invoke(cwd, ...args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function nodeTask(id: string, script: string, fields: Record<string, unknown> = {}) {
  return { id, command: process.execPath, args: ['-e', script], ...fields };
}

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ibe-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'project with spaces');
  await mkdir(directory);
  await writeFile(join(directory, 'source.txt'), 'hello');
  const tasks = [
    nodeTask('package', `const fs = require('node:fs'); fs.copyFileSync('compiled.txt', 'package.txt');`, {
      inputs: ['compiled.txt'], outputs: ['package.txt'], dependsOn: ['compile'],
    }),
    nodeTask('compile', `const fs = require('node:fs'); fs.copyFileSync('source.txt', 'compiled.txt');`, {
      inputs: ['source.txt'], outputs: ['compiled.txt'],
    }),
    nodeTask('check', `require('node:fs').writeFileSync('check.txt', 'ok');`, { outputs: ['check.txt'] }),
  ];
  await writeFile(join(directory, 'build.json'), JSON.stringify({ tasks }));
  return { root, directory };
}

test('provides help and version without loading a project', async (t) => {
  const { root } = await project(t);
  assert.match(success(root), /Usage: ibe <command>/u);
  assert.match(success(root, '--help'), /--force/u);
  assert.equal(success(root, '--version').trim(), version);
});

test('plans, builds and checks a selected dependency closure with an explicit configuration path', async (t) => {
  const { root, directory } = await project(t);
  const config = ['--config', join(directory, 'build.json')];
  const graph = success(root, 'graph', 'package', ...config);
  assert.deepEqual(graph.trim().split(/\r?\n/u), ['compile', 'package <- compile']);
  const plan = success(root, 'plan', 'package', ...config);
  assert.match(plan, /RUN\s+compile .*No valid successful cache record/u);
  assert.match(plan, /WAIT\s+package .*Waiting for dependency results/u);
  assert.equal(existsSync(join(directory, '.incremental-build')), false);

  const built = success(root, 'build', 'package', ...config, '--jobs', '2');
  assert.match(built, /EXECUTED\s+compile/u);
  assert.match(built, /EXECUTED\s+package/u);
  assert.match(built, /2 executed, 0 skipped, 0 failed/u);
  assert.equal(await readFile(join(directory, 'package.txt'), 'utf8'), 'hello');
  assert.equal(existsSync(join(directory, 'check.txt')), false);

  const reused = success(root, 'build', 'package', ...config);
  assert.match(reused, /0 executed, 2 skipped/u);
  const status = success(root, 'status', 'package', ...config);
  assert.match(status, /UP-TO-DATE\s+compile/u);
  assert.match(status, /UP-TO-DATE\s+package/u);
  await writeFile(join(directory, 'source.txt'), 'changed');
  assert.match(success(root, 'status', 'package', ...config), /DIRTY\s+compile .*Task inputs changed/u);
});

test('forces execution in the selected closure and cleans only the requested task outputs', async (t) => {
  const { directory } = await project(t);
  assert.match(success(directory, 'build'), /3 executed/u);
  const forced = success(directory, 'build', 'package', '--force');
  assert.match(forced, /2 executed, 0 skipped/u);
  assert.match(forced, /A full rebuild was requested/u);
  assert.doesNotMatch(forced, /EXECUTED\s+check/u);

  await writeFile(join(directory, 'keep.txt'), 'unrelated');
  await writeFile(join(directory, '.incremental-build', 'notes.txt'), 'unrelated metadata');
  assert.match(success(directory, 'clean', 'package'), /CLEANED\s+package \(1 output files removed\)/u);
  assert.equal(existsSync(join(directory, 'package.txt')), false);
  assert.equal(existsSync(join(directory, 'compiled.txt')), true);
  assert.equal(existsSync(join(directory, 'check.txt')), true);
  assert.match(success(directory, 'plan', 'package'), /RUN\s+package .*No valid successful cache record/u);
  assert.match(success(directory, 'build', 'package'), /1 executed, 1 skipped/u);

  success(directory, 'clean');
  for (const file of ['package.txt', 'compiled.txt', 'check.txt']) {
    assert.equal(existsSync(join(directory, file)), false);
  }
  assert.equal(await readFile(join(directory, 'keep.txt'), 'utf8'), 'unrelated');
  assert.equal(await readFile(join(directory, '.incremental-build', 'notes.txt'), 'utf8'), 'unrelated metadata');
  assert.match(success(directory, 'build'), /3 executed/u);
});

test('reports failed and blocked tasks, captures diagnostics, and exits unsuccessfully', async (t) => {
  const { directory } = await project(t);
  const tasks = [
    nodeTask('compile', `process.stdout.write('started'); process.stderr.write('diagnostic'); process.exitCode = 9;`),
    nodeTask('package', `throw new Error('unexpected execution');`, { dependsOn: ['compile'] }),
    nodeTask('check', `process.exitCode = 0;`),
  ];
  await writeFile(join(directory, 'build.json'), JSON.stringify({ tasks, maxParallel: 2 }));
  const result = invoke(directory, 'build');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FAILED\s+compile \(Command exited with code 9\)/u);
  assert.match(result.stdout, /started/u);
  assert.match(result.stdout, /BLOCKED\s+package \(blocked by compile\)/u);
  assert.match(result.stdout, /1 executed, 0 skipped, 1 failed, 1 blocked/u);
  assert.match(result.stderr, /diagnostic/u);
});

test('rejects invalid commands, options and targets before changing artifacts', async (t) => {
  const { directory } = await project(t);
  success(directory, 'build');
  const cases = [
    { args: ['unknown'], expected: /Unknown command/u },
    { args: ['build', '--jobs', '0'], expected: /positive safe integer/u },
    { args: ['plan', '--force'], expected: /only supported by build/u },
    { args: ['build', '--config', 'missing.json'], expected: /Unable to load configuration/u },
    { args: ['clean', 'compile', 'missing'], expected: /Unknown task "missing"/u },
  ];
  for (const { args, expected } of cases) {
    const result = invoke(directory, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
  assert.equal(existsSync(join(directory, 'compiled.txt')), true);
});

test('ignores unrelated inherited variables without hiding changes visible to a task', async (t) => {
  const { directory } = await project(t);
  const selected = nodeTask('env', `require('node:fs').writeFileSync('out.txt',
    JSON.stringify([process.env.IBE_INPUT, process.env.IBE_NOISE ?? null, process.env.IBE_FIXED]));`, {
    outputs: ['out.txt'], inheritEnv: ['IBE_INPUT'], env: { IBE_FIXED: 'override' },
  });
  const inherited = nodeTask('default', `require('node:fs').writeFileSync('default.txt', process.env.IBE_NOISE);`, {
    outputs: ['default.txt'],
  });
  await writeFile(join(directory, 'build.json'), JSON.stringify({ tasks: [selected, inherited] }));

  function build(input: string, noise: string): string {
    const result = spawnSync(process.execPath, [cli, 'build'], {
      cwd: directory, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, IBE_INPUT: input, IBE_NOISE: noise, IBE_FIXED: 'inherited' },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  }

  assert.match(build('first', 'one'), /2 executed, 0 skipped/u);
  assert.equal(await readFile(join(directory, 'out.txt'), 'utf8'), '["first",null,"override"]');
  const changedNoise = build('first', 'two');
  assert.match(changedNoise, /SKIPPED\s+env/u);
  assert.match(changedNoise, /EXECUTED\s+default.*Task execution environment changed/u);
  assert.equal(await readFile(join(directory, 'default.txt'), 'utf8'), 'two');
  assert.match(build('second', 'two'), /EXECUTED\s+env.*Task execution environment changed/u);
  assert.equal(await readFile(join(directory, 'out.txt'), 'utf8'), '["second",null,"override"]');
});
