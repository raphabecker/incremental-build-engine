interface GraphTask {
  readonly id: string;
  readonly dependsOn: readonly string[];
}

type EdgeIndex = ReadonlyMap<string, readonly string[]>;

function edgesOf(index: EdgeIndex, taskId: string): readonly string[] {
  const edges = index.get(taskId);
  if (!edges) {
    throw new Error(`Unknown task ${JSON.stringify(taskId)}`);
  }
  return edges;
}

function sortTopologically(ids: readonly string[], dependencies: EdgeIndex): string[] {
  const order: string[] = [];
  const completed = new Set<string>();
  const active = new Set<string>();
  const stack: { id: string; edges: Iterator<string> }[] = [];

  function enter(id: string): void {
    active.add(id);
    stack.push({ id, edges: edgesOf(dependencies, id).values() });
  }

  for (const id of ids) {
    if (completed.has(id)) {
      continue;
    }
    enter(id);

    // A frame stays on the stack until all of its prerequisites have been visited.
    let current = stack.at(-1);
    while (current) {
      const next = current.edges.next();
      if (next.done) {
        order.push(current.id);
        completed.add(current.id);
        active.delete(current.id);
        stack.pop();
      } else if (active.has(next.value)) {
        const start = stack.findIndex((frame) => frame.id === next.value);
        const cycle = stack.slice(start).map((frame) => frame.id);
        cycle.push(next.value);
        throw new Error(`Dependency cycle detected (${cycle.join(' -> ')})`);
      } else if (!completed.has(next.value)) {
        enter(next.value);
      }
      current = stack.at(-1);
    }
  }

  return order;
}

function reachableFrom(start: readonly string[], index: EdgeIndex): ReadonlySet<string> {
  const visited = new Set(start);
  // Set iteration visits the IDs added while following edges.
  for (const id of visited) {
    for (const adjacent of edgesOf(index, id)) {
      visited.add(adjacent);
    }
  }
  return visited;
}

export class TaskGraph {
  readonly #dependencies = new Map<string, readonly string[]>();
  readonly #dependents = new Map<string, string[]>();
  readonly #order: readonly string[];

  constructor(tasks: readonly GraphTask[]) {
    for (const { id, dependsOn } of tasks) {
      if (this.#dependencies.has(id)) {
        throw new Error(`Duplicate task ID ${JSON.stringify(id)}`);
      }
      this.#dependencies.set(id, Object.freeze([...dependsOn].sort()));
      this.#dependents.set(id, []);
    }

    const ids = [...this.#dependencies.keys()].sort();
    for (const id of ids) {
      const dependencies = edgesOf(this.#dependencies, id);
      const seen = new Set<string>();
      for (const dependency of dependencies) {
        const dependents = this.#dependents.get(dependency);
        if (!dependents) {
          throw new Error(`Task ${JSON.stringify(id)} depends on unknown task ${JSON.stringify(dependency)}`);
        }
        if (seen.has(dependency)) {
          throw new Error(`Task ${JSON.stringify(id)} has duplicate dependency ${JSON.stringify(dependency)}`);
        }
        seen.add(dependency);
        dependents.push(id);
      }
    }

    for (const dependents of this.#dependents.values()) {
      Object.freeze(dependents);
    }
    this.#order = Object.freeze(sortTopologically(ids, this.#dependencies));
  }

  dependenciesOf(taskId: string): readonly string[] {
    return edgesOf(this.#dependencies, taskId);
  }

  dependentsOf(taskId: string): readonly string[] {
    return edgesOf(this.#dependents, taskId);
  }

  topologicalOrder(): readonly string[] {
    return this.#order;
  }

  transitiveDependenciesOf(taskId: string): readonly string[] {
    const dependencies = reachableFrom(this.dependenciesOf(taskId), this.#dependencies);
    return this.#order.filter((id) => dependencies.has(id));
  }

  /** Returns the selected tasks and all their prerequisites in topological order. */
  dependencyClosure(taskIds: readonly string[]): readonly string[] {
    const required = reachableFrom(taskIds, this.#dependencies);
    return this.#order.filter((id) => required.has(id));
  }

  /** Returns the changed tasks and their transitive dependents in topological order. */
  affectedTasks(changedTaskIds: readonly string[]): readonly string[] {
    const affected = reachableFrom(changedTaskIds, this.#dependents);
    return this.#order.filter((id) => affected.has(id));
  }
}
