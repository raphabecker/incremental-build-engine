import type { TaskGraph } from '../graph/task-graph.ts';

export interface TaskConfig {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly dependsOn: readonly string[];
  readonly inheritEnv?: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface BuildConfig {
  readonly projectRoot: string;
  readonly maxParallel: number;
  readonly tasks: readonly TaskConfig[];
  readonly graph: TaskGraph;
}
