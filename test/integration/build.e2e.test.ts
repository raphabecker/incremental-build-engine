import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TaskCache } from '../../src/cache/task-cache.ts';
import { hashJson } from '../../src/hashing/content.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const cli = process.env.IBE_TEST_COMPILED === '1'
  ? join(repository, 'dist', 'cli', 'main.js')
  : join(repository, 'src', 'cli', 'main.ts');

async function fixture(t: TestContext, source: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ibe-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(join(repository, source), root, {
    recursive: true,
    filter: (path) => !['dist', '.incremental-build'].includes(basename(path)),
  });
  return root;
}

function command(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.error, undefined);
  return result;
}

function success(root: string, ...args: string[]): string {
  const result = command(root, ...args);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
}

async function artifacts(root: string) {
  const directory = join(root, 'dist');
  const entries = await readdir(directory);
  return Promise.all(entries.sort().map(async (path) => ({
    path,
    bytes: await readFile(join(directory, path)),
    mode: (await stat(join(directory, path))).mode & 0o777,
  })));
}

test('incremental report builds match clean builds byte for byte after a selective change', async (t) => {
  const root = await fixture(t, 'examples/reports');
  assert.match(success(root, 'build'), /3 executed, 0 skipped/u);
  assert.match(success(root, 'build'), /0 executed, 3 skipped/u);

  const source = join(root, 'data', 'sales.json');
  const sales = JSON.parse(await readFile(source, 'utf8')) as { quantity: number }[];
  assert.ok(sales[0]);
  sales[0].quantity = 5;
  await writeFile(source, JSON.stringify(sales));
  const incremental = success(root, 'build');
  assert.match(incremental, /EXECUTED\s+sales/u);
  assert.match(incremental, /EXECUTED\s+report/u);
  assert.match(incremental, /SKIPPED\s+stock/u);
  assert.match(incremental, /2 executed, 1 skipped/u);
  assert.match(await readFile(join(root, 'dist', 'report.md'), 'utf8'), /Revenue: \$30\.00/u);
  const incrementalArtifacts = await artifacts(root);

  success(root, 'clean');
  assert.match(success(root, 'build'), /3 executed, 0 skipped/u);
  assert.deepEqual(await artifacts(root), incrementalArtifacts);
});

test('repairs altered outputs, missing outputs and damaged cache metadata across processes', async (t) => {
  const root = await fixture(t, 'examples/library');
  success(root, 'build');
  const expected = await artifacts(root);

  await writeFile(join(root, 'dist', 'math.mjs'), 'tampered');
  const repaired = success(root, 'build');
  assert.match(repaired, /EXECUTED\s+math .*Expected outputs differ/u);
  assert.match(repaired, /SKIPPED\s+package/u);
  assert.deepEqual(await artifacts(root), expected);

  await rm(join(root, 'dist', 'package.json'));
  assert.match(success(root, 'build'), /EXECUTED\s+package .*An expected output is missing/u);
  const metadata = join(root, '.incremental-build', `${hashJson('labels')}.json`);
  await writeFile(metadata, '{"version":');
  assert.match(success(root, 'build'), /EXECUTED\s+labels .*No valid successful cache record/u);
  await rm(metadata);
  assert.match(success(root, 'build'), /EXECUTED\s+labels .*No valid successful cache record/u);
  assert.deepEqual(await artifacts(root), expected);
  assert.match(success(root, 'build'), /0 executed, 3 skipped/u);
});

test('preserves independent successes and never caches a partial or omitted output', async (t) => {
  const root = await fixture(t, 'test/fixtures/failure');
  const cache = new TaskCache(root);
  const mode = join(root, 'mode.txt');
  const originalMode = await readFile(mode);
  success(root, 'build');
  await writeFile(mode, 'fail');
  const failed = command(root, 'build');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /FAILED\s+compile .*code 7/u);
  assert.match(failed.stderr, /fixture compilation failed/u);
  assert.match(failed.stdout, /BLOCKED\s+package/u);
  assert.match(failed.stdout, /SKIPPED\s+check/u);
  assert.equal(await cache.read('compile'), undefined);
  assert.ok(await cache.read('check'));

  await writeFile(mode, 'omit');
  const omitted = command(root, 'build');
  assert.equal(omitted.status, 1);
  assert.match(omitted.stdout, /missing expected output/u);
  assert.equal(await cache.read('compile'), undefined);
  assert.equal(existsSync(join(root, 'dist', 'intermediate.txt')), false);

  await writeFile(mode, originalMode);
  assert.match(success(root, 'build'), /1 executed, 2 skipped/u);
  assert.equal(await readFile(join(root, 'dist', 'package.txt'), 'utf8'), 'package(compiled)');
});

test('an interrupted CLI build stops its child, discards incomplete success and releases the lock', async (t) => {
  const root = await fixture(t, 'test/fixtures/failure');
  await writeFile(join(root, 'mode.txt'), 'wait');
  const marker = join(root, 'dist', 'intermediate.txt');
  const args = [cli, 'build', '--jobs', '1'];
  // Windows process.kill cannot deliver a catchable SIGINT. Emit it inside the CLI process there.
  const windowsHarness = `
    import { existsSync } from 'node:fs';
    const cliUrl = process.argv[1];
    process.argv = [process.execPath, cliUrl, 'build', '--jobs', '1'];
    const timer = setInterval(() => {
      if (existsSync('dist/intermediate.txt')) { clearInterval(timer); process.emit('SIGINT'); }
    }, 15);
    try { await import(cliUrl); } finally { clearInterval(timer); }
  `;
  const child = spawn(process.execPath, process.platform === 'win32'
    ? ['--input-type=module', '-e', windowsHarness, pathToFileURL(cli).href]
    : args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const deadline = Date.now() + 8_000;
  try {
    while (!existsSync(marker)) {
      assert.ok(Date.now() < deadline, `Timed out waiting for child output\n${output}`);
      await delay(15);
    }
    if (process.platform !== 'win32') child.kill('SIGINT');
    assert.equal(await closed, 130, output);
    assert.match(output, /CANCELLED\s+compile/u);
    assert.equal(await new TaskCache(root).read('compile'), undefined);
    assert.equal(existsSync(join(root, 'dist', 'package.txt')), false);
    assert.equal(existsSync(join(root, '.incremental-build', 'build.lock')), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
});
