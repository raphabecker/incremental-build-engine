import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fingerprintInputs, hashFile } from '../../src/hashing/content.ts';
import { fingerprintTask, taskEnvironment } from '../../src/hashing/task-fingerprint.ts';
import type { TaskConfig } from '../../src/types/config.ts';

const task: TaskConfig = {
  id: 'bundle', command: 'node', args: ['bundle.mjs', 'production'],
  inputs: ['src'], outputs: ['dist/bundle.js'], dependsOn: [], env: {},
};

async function project(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ibe-hash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('hashes the file bytes with SHA-256', async (t) => {
  const filename = join(await project(t), 'input');
  await writeFile(filename, 'abc');
  assert.equal(await hashFile(filename), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('fingerprints input additions, deletions, renames and same-timestamp edits', async (t) => {
  const root = await project(t);
  const current = () => fingerprintTask(root, task, [], {});
  const missing = await current();
  assert.deepEqual(await fingerprintInputs(root, task), [{ kind: 'missing', path: 'src' }]);

  await mkdir(join(root, 'src'));
  const empty = await current();
  assert.notEqual(empty.inputsHash, missing.inputsHash);

  const first = join(root, 'src', 'a.js');
  const time = new Date('2020-01-01T00:00:00.000Z');
  await writeFile(first, 'abc');
  await utimes(first, time, time);
  const added = await current();
  assert.notEqual(added.inputsHash, empty.inputsHash);

  await writeFile(first, 'xyz');
  await utimes(first, time, time);
  const edited = await current();
  assert.notEqual(edited.inputsHash, added.inputsHash);

  const second = join(root, 'src', 'b.js');
  await rename(first, second);
  assert.notEqual((await current()).inputsHash, edited.inputsHash);
  await rm(second);
  assert.equal((await current()).key, empty.key);
});

test('canonicalizes paths, declarations, environment entries and dependency result order', async (t) => {
  const root = await project(t);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'z.js'), 'z');
  await writeFile(join(root, 'src', 'a.js'), 'a');
  const config = {
    ...task,
    inputs: ['src/z.js', 'src', 'lock.json'],
    outputs: ['dist/one.js', 'dist/two.js'],
    dependsOn: ['styles', 'assets'],
    env: { MODE: 'production', FEATURE: 'enabled' },
  };
  const permuted = {
    ...config,
    inputs: config.inputs.toReversed(), outputs: config.outputs.toReversed(),
    dependsOn: config.dependsOn.toReversed(), env: { FEATURE: 'enabled', MODE: 'production' },
  };
  const assets = await fingerprintTask(root, { ...task, id: 'assets' }, [], {});
  const styles = await fingerprintTask(root, { ...task, id: 'styles' }, [], {});
  const dependencies = [
    { id: 'styles', taskKey: styles.key, outputsHash: 'a'.repeat(64) },
    { id: 'assets', taskKey: assets.key, outputsHash: 'b'.repeat(64) },
  ];
  const left = await fingerprintTask(root, config, dependencies, { Z: 'last', A: 'first' });
  const right = await fingerprintTask(root, permuted, dependencies.toReversed(), { A: 'first', Z: 'last' });

  assert.deepEqual(left, right);
  assert.deepEqual((await fingerprintInputs(root, config)).map(({ path }) => path), [
    'lock.json', 'src', 'src/a.js', 'src/z.js',
  ]);
});

test('changes the relevant component for configuration, environment and dependency changes', async (t) => {
  const root = await project(t);
  const config = { ...task, dependsOn: ['assets'], env: { MODE: 'task' } };
  const environment = taskEnvironment(config.env, { MODE: 'inherited', LANG: 'test' });
  const assets = { id: 'assets', taskKey: 'a'.repeat(64), outputsHash: 'b'.repeat(64) };
  const base = await fingerprintTask(root, config, [assets], environment);
  assert.deepEqual(environment, { LANG: 'test', MODE: 'task' });

  const changedArgs = await fingerprintTask(root, { ...config, args: config.args.toReversed() }, [assets], environment);
  const changedEnvironment = await fingerprintTask(root, config, [assets], { ...environment, LANG: 'other' });
  const changedKey = await fingerprintTask(root, config, [{ ...assets, taskKey: 'c'.repeat(64) }], environment);
  const changedOutput = await fingerprintTask(root, config, [{ ...assets, outputsHash: 'c'.repeat(64) }], environment);

  assert.notEqual(changedArgs.configurationHash, base.configurationHash);
  assert.notEqual(changedEnvironment.environmentHash, base.environmentHash);
  assert.notEqual(changedKey.dependenciesHash, base.dependenciesHash);
  assert.notEqual(changedOutput.dependenciesHash, base.dependenciesHash);
  for (const changed of [changedArgs, changedEnvironment, changedKey, changedOutput]) {
    assert.notEqual(changed.key, base.key);
    assert.equal(changed.inputsHash, base.inputsHash);
  }
  await assert.rejects(fingerprintTask(root, config, [], environment), /each declared dependency/u);
  await assert.rejects(fingerprintTask(root, config, [{ ...assets, id: 'other' }], environment), /missing a fingerprint for dependency "assets"/u);
});

test('rejects a linked directory discovered inside an input tree', async (t) => {
  const root = await project(t);
  await mkdir(join(root, 'src'));
  await mkdir(join(root, 'outside'));
  await symlink(join(root, 'outside'), join(root, 'src', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(fingerprintInputs(root, task), /"src\/linked".*without symbolic links/u);
});

test('fingerprints only the effective environment when inheritance is restricted', async (t) => {
  const root = await project(t);
  const restricted = { ...task, inheritEnv: ['MODE'], env: { FIXED: 'override' } };
  const inherited = { MODE: 'release', NOISE: 'first', FIXED: 'inherited', PATH: '/bin', SystemRoot: 'windows' };
  const base = taskEnvironment(restricted.env, inherited, restricted.inheritEnv);
  assert.equal(base.MODE, 'release');
  assert.equal(base.FIXED, 'override');
  assert.equal(base.PATH, '/bin');
  assert.equal(base.NOISE, undefined);
  if (process.platform === 'win32') assert.equal(base.SYSTEMROOT, 'windows');
  const current = (changes: NodeJS.ProcessEnv) => fingerprintTask(root, restricted, [],
    taskEnvironment(restricted.env, { ...inherited, ...changes }, restricted.inheritEnv));
  assert.equal((await current({ NOISE: 'second' })).key, (await current({})).key);
  assert.notEqual((await current({ MODE: 'debug' })).key, (await current({})).key);
  assert.notEqual((await current({ PATH: '/other' })).key, (await current({})).key);
  assert.equal(taskEnvironment({}, inherited).NOISE, 'first');
});
