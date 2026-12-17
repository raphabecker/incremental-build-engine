import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { executeTask } from '../../src/executor/task-executor.ts';

const options = { cwd: process.cwd(), environment: { ...process.env, IBE_TEST_MODE: 'executor' } };

test('captures the exit code and both streams while preserving arguments and environment', async () => {
  const args = ['space separated', 'a&b', '$(literal)'];
  const script = `
    process.stdout.write(JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd(), mode: process.env.IBE_TEST_MODE }));
    process.stderr.write('diagnostic');
    process.exitCode = 7;
  `;
  const result = await executeTask({ command: process.execPath, args: ['-e', script, '--', ...args] }, options);

  assert.equal(result.exitCode, 7);
  assert.equal(result.signal, null);
  assert.equal(result.cancelled, false);
  assert.equal(result.error, undefined);
  assert.deepEqual(JSON.parse(result.stdout), { args, cwd: options.cwd, mode: 'executor' });
  assert.equal(result.stderr, 'diagnostic');
  assert.ok(result.durationMs > 0);
});

test('reports a missing executable as a task error', async () => {
  const result = await executeTask({ command: join(options.cwd, 'absent-executable'), args: [] }, options);
  assert.match(result.error ?? '', /ENOENT/u);
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.cancelled, false);
});

test('does not launch a command when already cancelled', async () => {
  const result = await executeTask({ command: process.execPath, args: ['-e', 'process.exitCode = 1'] }, {
    ...options, signal: AbortSignal.abort(),
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.exitCode, null);
  assert.equal(result.error, undefined);
});
