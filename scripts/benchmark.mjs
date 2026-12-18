import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL(process.argv.includes('--source')
  ? '../src/cli/main.ts' : '../dist/cli/main.js', import.meta.url));
const groups = 3;
const leavesPerGroup = 8;
const inputBytes = 32 * 1024;
const maxParallel = 4;
const trials = 3;
const phases = { clean: [], unchanged: [], singleEdit: [] };

const worker = `
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
const [output, ...inputs] = process.argv.slice(2);
const hash = createHash('sha256');
for (const input of inputs) {
  const bytes = await readFile(input);
  hash.update(String(bytes.length));
  hash.update('\\n');
  hash.update(bytes);
}
await mkdir('dist', { recursive: true });
await writeFile(output, hash.digest('hex') + '\\n');
`;

function task(id, inputFiles, dependencies = []) {
  const output = `dist/${id}.txt`;
  return {
    id,
    command: process.execPath,
    inheritEnv: [],
    args: ['worker.mjs', output, ...inputFiles],
    inputs: ['worker.mjs', ...inputFiles],
    outputs: [output],
    dependsOn: dependencies,
  };
}

async function generate(root) {
  const tasks = [];
  const aggregates = [];
  await mkdir(join(root, 'inputs'));
  await writeFile(join(root, 'worker.mjs'), worker);
  for (let group = 0; group < groups; group += 1) {
    const leaves = [];
    for (let index = 0; index < leavesPerGroup; index += 1) {
      const id = `leaf-${group}-${index}`;
      const input = `inputs/${id}.txt`;
      await writeFile(join(root, input), Buffer.alloc(inputBytes, group * leavesPerGroup + index + 65));
      tasks.push(task(id, [input]));
      leaves.push(id);
    }
    const aggregate = `group-${group}`;
    tasks.push(task(aggregate, leaves.map((id) => `dist/${id}.txt`), leaves));
    aggregates.push(aggregate);
  }
  tasks.push(task('final', aggregates.map((id) => `dist/${id}.txt`), aggregates));
  await writeFile(join(root, 'build.json'), JSON.stringify({ maxParallel, tasks }));
  return tasks.length;
}

function measure(root, expectedExecuted, taskCount) {
  const start = performance.now();
  const result = spawnSync(process.execPath, [cli, 'build'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  const duration = performance.now() - start;
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(result.stdout.includes(`${expectedExecuted} executed, ${taskCount - expectedExecuted} skipped, 0 failed`), result.stdout);
  return duration;
}

function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

let taskCount = 0;
for (let trial = 0; trial < trials; trial += 1) {
  const root = await mkdtemp(join(tmpdir(), 'ibe-benchmark-'));
  try {
    taskCount = await generate(root);
    phases.clean.push(measure(root, taskCount, taskCount));
    phases.unchanged.push(measure(root, 0, taskCount));
    await writeFile(join(root, 'inputs', 'leaf-0-0.txt'), Buffer.alloc(inputBytes, 90));
    phases.singleEdit.push(measure(root, 3, taskCount));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log(`Node ${process.version}, ${process.platform} ${process.arch}, ${availableParallelism()} available logical CPUs`);
console.log(`${taskCount} tasks, ${groups * leavesPerGroup} input files of ${inputBytes} bytes, concurrency ${maxParallel}, ${trials} trials`);
for (const [phase, measurements] of Object.entries(phases)) {
  console.log(`${phase.padEnd(12)} median ${median(measurements).toFixed(1)} ms (trials ${measurements.map((value) => value.toFixed(1)).join(', ')})`);
}
