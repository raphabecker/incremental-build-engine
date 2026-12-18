import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../../src/config/load-config.ts';

const baseTask = { id: 'compile', command: 'node' };

async function project(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ibe-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeConfig(root: string, value: unknown): Promise<string> {
  const filename = join(root, 'build.json');
  await writeFile(filename, JSON.stringify(value));
  return filename;
}

test('loads task options and resolves paths relative to the configuration file', async (t) => {
  const root = await project(t);
  const configDirectory = join(root, 'nested project');
  await mkdir(join(configDirectory, 'src'), { recursive: true });
  await writeFile(join(configDirectory, 'src', 'main.js'), 'export const answer = 42;');

  const filename = await writeConfig(configDirectory, {
    maxParallel: 3,
    tasks: [
      {
        ...baseTask,
        args: ['compile script.js', '', '--mode=production'],
        inputs: ['.\\src\\main.js', 'assets/', 'missing.txt'],
        outputs: ['build\\temp\\..\\main.js'],
        dependsOn: ['prepare'],
        inheritEnv: ['BUILD_MODE'],
        env: { BUILD_MODE: 'production', EMPTY: '' },
      },
      { id: 'prepare', command: 'node' },
    ],
  });

  const { graph, ...config } = await loadConfig(filename);
  assert.deepEqual(graph.topologicalOrder(), ['prepare', 'compile']);
  assert.deepEqual(config, {
    projectRoot: await realpath(configDirectory),
    maxParallel: 3,
    tasks: [
      {
        ...baseTask,
        args: ['compile script.js', '', '--mode=production'],
        inputs: ['src/main.js', 'assets', 'missing.txt'],
        outputs: ['build/main.js'],
        dependsOn: ['prepare'],
        inheritEnv: ['BUILD_MODE'],
        env: { BUILD_MODE: 'production', EMPTY: '' },
      },
      { id: 'prepare', command: 'node', args: [], inputs: [], outputs: [], dependsOn: [], env: {} },
    ],
  });
});

test('accepts UTF-8 BOM and defaults to one worker', async (t) => {
  const filename = join(await project(t), 'build.json');
  await writeFile(filename, `\uFEFF${JSON.stringify({ tasks: [baseTask] })}`);
  assert.equal((await loadConfig(filename)).maxParallel, 1);
});

test('includes the configuration filename in read and JSON errors', async (t) => {
  const filename = join(await project(t), 'build.json');
  await assert.rejects(loadConfig(filename), /build\.json.*\n.*ENOENT/u);
  await writeFile(filename, '{"tasks": [}');
  await assert.rejects(loadConfig(filename), /build\.json.*\nInvalid JSON/u);
});

test('reports the configuration filename and the task cycle', async (t) => {
  const filename = await writeConfig(await project(t), {
    tasks: [
      { ...baseTask, dependsOn: ['prepare'] },
      { id: 'prepare', command: 'node', dependsOn: ['compile'] },
    ],
  });

  await assert.rejects(loadConfig(filename), /build\.json.*\nDependency cycle detected \(compile -> prepare -> compile\)/u);
});

const invalidDefinitions = [
  { name: 'non-object configuration', value: null, error: /Configuration must be an object/u },
  { name: 'unknown configuration field', value: { concurrency: 2 }, error: /unknown field "concurrency"/u },
  { name: 'missing tasks', value: {}, error: /tasks must be a non-empty array/u },
  { name: 'empty tasks', value: { tasks: [] }, error: /tasks must be a non-empty array/u },
  ...[0, -1, 1.5, '3', null, 2 ** 53].map((maxParallel) => ({
    name: `invalid maxParallel ${JSON.stringify(maxParallel)}`,
    value: { tasks: [baseTask], maxParallel },
    error: /maxParallel must be a positive safe integer/u,
  })),
  { name: 'invalid task shape', value: { tasks: ['compile'] }, error: /tasks\[0\] must be an object/u },
  { name: 'invalid task ID', value: { tasks: [{ ...baseTask, id: '--force' }] }, error: /tasks\[0\]\.id must start/u },
  { name: 'blank command', value: { tasks: [{ ...baseTask, command: ' ' }] }, error: /\.command must be non-empty/u },
  { name: 'unknown task field', value: { tasks: [{ ...baseTask, dependOn: [] }] }, error: /unknown field "dependOn"/u },
  { name: 'invalid argument', value: { tasks: [{ ...baseTask, args: [1] }] }, error: /\.args\[0\] must be a string/u },
  { name: 'invalid input list', value: { tasks: [{ ...baseTask, inputs: 'src' }] }, error: /\.inputs must be an array/u },
  { name: 'invalid output list', value: { tasks: [{ ...baseTask, outputs: null }] }, error: /\.outputs must be an array/u },
  { name: 'invalid environment value', value: { tasks: [{ ...baseTask, env: { MODE: 2 } }] }, error: /\.env\.MODE must be a string/u },
  { name: 'invalid environment name', value: { tasks: [{ ...baseTask, env: { 'A=B': 'value' } }] }, error: /invalid environment variable name "A=B"/u },
  { name: 'ambiguous environment names', value: { tasks: [{ ...baseTask, env: { Path: 'a', PATH: 'b' } }] }, error: /\.env contains duplicate value "PATH"/u },
  { name: 'invalid inherited environment list', value: { tasks: [{ ...baseTask, inheritEnv: 'MODE' }] }, error: /\.inheritEnv must be an array/u },
  { name: 'invalid inherited environment name', value: { tasks: [{ ...baseTask, inheritEnv: ['A=B'] }] }, error: /invalid environment variable name "A=B"/u },
  { name: 'ambiguous inherited environment names', value: { tasks: [{ ...baseTask, inheritEnv: ['Path', 'PATH'] }] }, error: /\.inheritEnv contains duplicate value "PATH"/u },
  { name: 'duplicate task IDs', value: { tasks: [baseTask, baseTask] }, error: /Duplicate task ID "compile"/u },
  { name: 'invalid dependency list', value: { tasks: [{ ...baseTask, dependsOn: 'compile' }] }, error: /\.dependsOn must be an array/u },
  { name: 'unknown dependency', value: { tasks: [{ ...baseTask, dependsOn: ['prepare'] }] }, error: /Task "compile" depends on unknown task "prepare"/u },
  { name: 'duplicate dependencies', value: { tasks: [{ ...baseTask, dependsOn: ['prepare', 'prepare'] }] }, error: /\.dependsOn contains duplicate value "prepare"/u },
];

for (const { name, value, error } of invalidDefinitions) {
  test(`rejects ${name}`, async (t) => {
    const filename = await writeConfig(await project(t), value);
    await assert.rejects(loadConfig(filename), error);
  });
}

test('rejects absolute paths, project escapes, and ambiguous file names', async (t) => {
  const root = await project(t);
  const invalidPaths = [
    ['/tmp/input', /must be relative/u],
    ['C:\\temp\\input', /must be relative/u],
    ['C:input', /must be relative/u],
    ['\\\\server\\share\\input', /must be relative/u],
    ['data\\..\\..\\input', /escapes the project directory/u],
    ['.', /must name a path inside the project/u],
    ['.INCREMENTAL-BUILD/state', /outside \.incremental-build/u],
    ['data/file.txt:stream', /invalid across platforms/u],
    ['data/con.txt', /invalid across platforms/u],
    ['data/file.', /invalid across platforms/u],
    ['   ', /must be a non-empty path/u],
  ] as const;

  for (const [input, error] of invalidPaths) {
    const filename = await writeConfig(root, { tasks: [{ ...baseTask, inputs: [input] }] });
    await assert.rejects(loadConfig(filename), error, input);
  }
});

test('rejects duplicate paths and overlapping output declarations', async (t) => {
  const root = await project(t);
  const first = { ...baseTask, outputs: ['dist/index.js'] };
  const second = { id: 'bundle', command: 'node' };
  const conflicts = [
    { tasks: [{ ...first, inputs: ['src/main', 'SRC\\.\\main'] }], error: /\.inputs contains duplicate value/u },
    { tasks: [{ ...first, outputs: ['dist/file', 'dist\\.\\file'] }], error: /\.outputs contains duplicate value/u },
    { tasks: [{ ...first, outputs: ['dist/'] }], error: /must name a file/u },
    { tasks: [{ ...first, inputs: ['DIST'] }], error: /overlaps an input of the same task/u },
    { tasks: [first, { ...second, outputs: ['DIST\\index.js'] }], error: /conflicting ownership.*"compile"/u },
    { tasks: [first, { ...second, outputs: ['dist/index.js/map'] }], error: /"bundle".*nested inside.*"compile"/u },
  ];

  for (const { tasks, error } of conflicts) {
    const filename = await writeConfig(root, { tasks });
    await assert.rejects(loadConfig(filename), error);
  }
});

test('requires a declared dependency for generated files and directory inputs', async (t) => {
  const root = await project(t);
  const producer = { ...baseTask, outputs: ['dist/index.js'] };
  const bridge = { id: 'prepare', command: 'node', dependsOn: ['compile'] };
  for (const input of ['dist/index.js', 'dist']) {
    const consumer = { id: 'package', command: 'node', inputs: [input] };
    const filename = await writeConfig(root, { tasks: [producer, bridge, consumer] });
    await assert.rejects(loadConfig(filename), /Task "package" must depend on "compile" to read generated input/u);
    await writeConfig(root, { tasks: [producer, bridge, { ...consumer, dependsOn: ['prepare'] }] });
    assert.deepEqual((await loadConfig(filename)).graph.transitiveDependenciesOf('package'), ['compile', 'prepare']);
  }
  const filename = await writeConfig(root, { tasks: [producer, { id: 'package', command: 'node', inputs: ['dist/index.js/child'] }] });
  await assert.rejects(loadConfig(filename), /input .* is nested inside Task "compile" output/u);
});

test('rejects an existing directory as an output and a file as a parent', async (t) => {
  const root = await project(t);
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'input.txt'), 'content');

  const output = await writeConfig(root, { tasks: [{ ...baseTask, outputs: ['dist'] }] });
  await assert.rejects(loadConfig(output), /output "dist" must be a regular file/u);

  const input = await writeConfig(root, { tasks: [{ ...baseTask, inputs: ['input.txt/nested'] }] });
  await assert.rejects(loadConfig(input), /input "input\.txt\/nested" has a parent that is not a directory/u);
});

test('rejects paths that traverse a directory symlink or junction', async (t) => {
  const root = await project(t);
  const configDirectory = join(root, 'project');
  const outside = join(root, 'outside');
  await mkdir(configDirectory);
  await mkdir(outside);
  await symlink(outside, join(configDirectory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

  const input = await writeConfig(configDirectory, { tasks: [{ ...baseTask, inputs: ['linked'] }] });
  await assert.rejects(loadConfig(input), /input "linked" traverses a symbolic link/u);

  const output = await writeConfig(configDirectory, { tasks: [{ ...baseTask, outputs: ['linked/missing.js'] }] });
  await assert.rejects(loadConfig(output), /output "linked\/missing\.js" traverses a symbolic link/u);
});
