import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TaskGraph } from '../../src/graph/task-graph.ts';

const tasks = [
  { id: 'release', dependsOn: ['check', 'assemble'] },
  { id: 'docs', dependsOn: [] },
  { id: 'styles', dependsOn: ['generate'] },
  { id: 'assemble', dependsOn: ['styles', 'compile'] },
  { id: 'check', dependsOn: ['lint'] },
  { id: 'generate', dependsOn: [] },
  { id: 'compile', dependsOn: ['generate'] },
  { id: 'lint', dependsOn: [] },
];

test('indexes direct dependencies and dependents', () => {
  const graph = new TaskGraph(tasks);

  assert.deepEqual(graph.dependenciesOf('assemble'), ['compile', 'styles']);
  assert.deepEqual(graph.dependentsOf('generate'), ['compile', 'styles']);
  assert.deepEqual(graph.dependenciesOf('generate'), []);
  assert.deepEqual(graph.dependentsOf('release'), []);
  assert.deepEqual(graph.dependenciesOf('docs'), []);
  assert.deepEqual(graph.dependentsOf('docs'), []);
});

test('produces the same topological order across declaration and edge permutations', () => {
  const graph = new TaskGraph(tasks);
  const permuted = new TaskGraph(tasks.toReversed().map(({ id, dependsOn }) => ({
    id,
    dependsOn: dependsOn.toReversed(),
  })));
  const order = graph.topologicalOrder();

  assert.deepEqual(order, ['generate', 'compile', 'styles', 'assemble', 'lint', 'check', 'docs', 'release']);
  assert.deepEqual(permuted.topologicalOrder(), order);
  for (const { id, dependsOn } of tasks) {
    for (const dependency of dependsOn) {
      assert.ok(order.indexOf(dependency) < order.indexOf(id));
    }
  }
});

test('finds transitive prerequisites through merging branches', () => {
  const graph = new TaskGraph(tasks);

  assert.deepEqual(graph.transitiveDependenciesOf('release'), [
    'generate', 'compile', 'styles', 'assemble', 'lint', 'check',
  ]);
  assert.deepEqual(graph.transitiveDependenciesOf('assemble'), ['generate', 'compile', 'styles']);
  assert.deepEqual(graph.transitiveDependenciesOf('generate'), []);
});

test('finds the changed tasks and their downstream dependents once', () => {
  const graph = new TaskGraph(tasks);

  assert.deepEqual(graph.affectedTasks(['docs', 'lint', 'generate', 'compile', 'lint']), [
    'generate', 'compile', 'styles', 'assemble', 'lint', 'check', 'docs', 'release',
  ]);
  assert.deepEqual(graph.affectedTasks(['styles']), ['styles', 'assemble', 'release']);
  assert.deepEqual(graph.affectedTasks(['release']), ['release']);
  assert.deepEqual(graph.affectedTasks([]), []);
});

test('supports empty and disconnected graphs', () => {
  const empty = new TaskGraph([]);
  const disconnected = new TaskGraph([{ id: 'b', dependsOn: [] }, { id: 'a', dependsOn: [] }]);

  assert.deepEqual(empty.topologicalOrder(), []);
  assert.deepEqual(empty.affectedTasks([]), []);
  assert.deepEqual(disconnected.topologicalOrder(), ['a', 'b']);
  assert.deepEqual(disconnected.affectedTasks(['b']), ['b']);
});

test('rejects malformed references when used outside the configuration loader', () => {
  const release = { id: 'release', dependsOn: [] };
  assert.throws(() => new TaskGraph([release, release]), /Duplicate task ID "release"/u);
  assert.throws(() => new TaskGraph([{
    id: 'release', dependsOn: ['missing'],
  }]), /Task "release" depends on unknown task "missing"/u);
  assert.throws(() => new TaskGraph([
    { id: 'release', dependsOn: ['build', 'build'] },
    { id: 'build', dependsOn: [] },
  ]), /Task "release" has duplicate dependency "build"/u);

  const graph = new TaskGraph(tasks);
  assert.throws(() => graph.dependenciesOf('missing'), /Unknown task "missing"/u);
  assert.throws(() => graph.dependentsOf('missing'), /Unknown task "missing"/u);
  assert.throws(() => graph.transitiveDependenciesOf('missing'), /Unknown task "missing"/u);
  assert.throws(() => graph.affectedTasks(['docs', 'missing']), /Unknown task "missing"/u);
});

test('reports self-dependencies as closed cycle paths', () => {
  assert.throws(() => new TaskGraph([{ id: 'self', dependsOn: ['self'] }]), /\(self -> self\)/u);
});

test('reports the same cycle without the acyclic path that reaches it', () => {
  const cyclic = [
    { id: 'source', dependsOn: ['build'] },
    { id: 'docs', dependsOn: [] },
    { id: 'app', dependsOn: ['docs', 'build'] },
    { id: 'build', dependsOn: ['generate'] },
    { id: 'generate', dependsOn: ['source'] },
  ];
  const expected = /^Dependency cycle detected \(build -> generate -> source -> build\)$/u;
  const permuted = cyclic.toReversed().map(({ id, dependsOn }) => ({ id, dependsOn: dependsOn.toReversed() }));

  assert.throws(() => new TaskGraph(cyclic), { message: expected });
  assert.throws(() => new TaskGraph(permuted), { message: expected });
});

test('retains the validated edges when the original task definitions change', () => {
  const build = { id: 'build', dependsOn: ['prepare'] };
  const graph = new TaskGraph([build, { id: 'prepare', dependsOn: [] }]);
  build.dependsOn.push('missing');
  build.id = 'changed';

  assert.deepEqual(graph.dependenciesOf('build'), ['prepare']);
  assert.deepEqual(graph.dependentsOf('prepare'), ['build']);
  assert.deepEqual(graph.topologicalOrder(), ['prepare', 'build']);
});

test('orders and traverses a dependency chain deeper than the JavaScript call stack', () => {
  const length = 12_000;
  const idAt = (index: number) => `task-${String(index).padStart(5, '0')}`;
  const chain = Array.from({ length }, (_, index) => ({
    id: idAt(index),
    dependsOn: index < length - 1 ? [idAt(index + 1)] : [],
  }));
  const expected = chain.map(({ id }) => id).reverse();
  const graph = new TaskGraph(chain);

  assert.deepEqual(graph.topologicalOrder(), expected);
  assert.deepEqual(graph.transitiveDependenciesOf(idAt(0)), expected.slice(0, -1));
  assert.deepEqual(graph.affectedTasks([idAt(length - 1)]), expected);
});
