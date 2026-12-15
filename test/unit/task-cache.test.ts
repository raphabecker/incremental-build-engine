import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { TaskCache } from '../../src/cache/task-cache.ts';
import { cacheDirectoryName } from '../../src/config/project-path.ts';
import { hashJson } from '../../src/hashing/content.ts';
import { fingerprintTask } from '../../src/hashing/task-fingerprint.ts';
import type { TaskConfig } from '../../src/types/config.ts';

const task: TaskConfig = {
  id: 'bundle', command: 'node', args: [], inputs: ['source'],
  outputs: ['dist/z.js', 'dist/a.js'], dependsOn: [], env: {},
};

async function project(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ibe-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist', 'a.js'), 'aaa');
  await writeFile(join(root, 'dist', 'z.js'), 'zzz');
  return root;
}

test('persists successful records across cache instances and replaces them atomically', async (t) => {
  const root = await project(t);
  const cache = new TaskCache(root);
  const first = await fingerprintTask(root, task, [], { PRIVATE: 'test-value' });
  const saved = await cache.recordSuccess(task, first);

  const reader = new TaskCache(root);
  assert.deepEqual(await reader.read(task.id), saved);
  assert.deepEqual(saved.outputs.map(({ path }) => path), ['dist/a.js', 'dist/z.js']);
  assert.ok(await reader.verifyOutputs(task, saved));

  await writeFile(join(root, 'source'), 'new input');
  const next = await fingerprintTask(root, task, [], { PRIVATE: 'test-value' });
  const replaced = await cache.recordSuccess(task, next);
  const filename = `${hashJson(task.id)}.json`;
  const directory = join(root, cacheDirectoryName);
  assert.notEqual(replaced.fingerprint.key, saved.fingerprint.key);
  assert.deepEqual(await reader.read(task.id), replaced);
  assert.deepEqual(await readdir(directory), [filename]);
  assert.doesNotMatch(await readFile(join(directory, filename), 'utf8'), /test-value/u);
});

test('detects changed, missing and differently declared outputs', async (t) => {
  const root = await project(t);
  const cache = new TaskCache(root);
  const entry = await cache.recordSuccess(task, await fingerprintTask(root, task, [], {}));
  const file = join(root, 'dist', 'a.js');

  assert.equal(await cache.verifyOutputs({ ...task, outputs: ['dist/a.js'] }, entry), false);
  assert.equal(await cache.verifyOutputs({ ...task, id: 'other' }, entry), false);
  await writeFile(file, 'AAA');
  assert.equal(await cache.verifyOutputs(task, entry), false);
  await writeFile(file, 'aaa');
  assert.equal(await cache.verifyOutputs(task, entry), true);
  await rm(file);
  assert.equal(await cache.verifyOutputs(task, entry), false);
});

test('treats missing, truncated and invalid metadata as cache misses and rewrites it', async (t) => {
  const root = await project(t);
  const cache = new TaskCache(root);
  assert.equal(await cache.read(task.id), undefined);
  await cache.invalidate(task.id);
  const fingerprint = await fingerprintTask(root, task, [], {});
  const saved = await cache.recordSuccess(task, fingerprint);
  const filename = join(root, cacheDirectoryName, `${hashJson(task.id)}.json`);
  const corrupt = [
    '{"version":1,',
    JSON.stringify({ ...saved, version: 2 }),
    JSON.stringify({ ...saved, taskId: 'other' }),
    JSON.stringify({ ...saved, fingerprint: { ...fingerprint, inputsHash: '0'.repeat(64) } }),
    JSON.stringify({ ...saved, outputsHash: '0'.repeat(64) }),
    JSON.stringify({ ...saved, outputs: [{ kind: 'file', path: '../outside', sha256: '0'.repeat(64), mode: 0 }] }),
    JSON.stringify({ ...saved, outputs: saved.outputs.toReversed() }),
  ];
  for (const data of corrupt) {
    await writeFile(filename, data);
    assert.equal(await cache.read(task.id), undefined);
  }

  await cache.recordSuccess(task, fingerprint);
  assert.deepEqual(await new TaskCache(root).read(task.id), saved);
});

test('does not persist incomplete results and can invalidate a previous success', async (t) => {
  const root = await project(t);
  const cache = new TaskCache(root);
  const fingerprint = await fingerprintTask(root, task, [], {});
  await cache.recordSuccess(task, fingerprint);
  await cache.invalidate(task.id);
  await rm(join(root, 'dist', 'z.js'));

  await assert.rejects(cache.recordSuccess(task, fingerprint), /missing expected output "dist\/z\.js"/u);
  assert.equal(await cache.read(task.id), undefined);
  await cache.invalidate(task.id);
  assert.deepEqual(await readdir(join(root, cacheDirectoryName)), []);
});

test('keeps concurrent records for independent tasks', async (t) => {
  const root = await project(t);
  const cache = new TaskCache(root);
  const other = { ...task, id: 'check', outputs: [] };
  const firstFingerprint = await fingerprintTask(root, task, [], {});
  const otherFingerprint = await fingerprintTask(root, other, [], {});
  const [first, second] = await Promise.all([
    cache.recordSuccess(task, firstFingerprint),
    cache.recordSuccess(other, otherFingerprint),
  ]);

  assert.deepEqual(await cache.read(task.id), first);
  assert.deepEqual(await cache.read(other.id), second);
  assert.ok(await cache.verifyOutputs(other, second));
  await cache.invalidate(task.id);
  assert.equal(await cache.read(task.id), undefined);
  assert.deepEqual(await cache.read(other.id), second);
});

test('rejects a cache directory redirected through a symlink or junction', async (t) => {
  const root = await project(t);
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(root, cacheDirectoryName), process.platform === 'win32' ? 'junction' : 'dir');
  const cache = new TaskCache(root);
  const fingerprint = await fingerprintTask(root, task, [], {});

  await assert.rejects(cache.read(task.id), /Cache path.*without symbolic links/u);
  await assert.rejects(cache.recordSuccess(task, fingerprint), /Cache path.*without symbolic links/u);
  assert.deepEqual(await readdir(outside), []);
});
