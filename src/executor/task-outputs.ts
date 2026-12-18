import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectProjectPath } from '../config/project-path.ts';
import type { TaskConfig } from '../types/config.ts';

export async function removeTaskOutputs(projectRoot: string, task: TaskConfig, signal?: AbortSignal): Promise<number> {
  let removed = 0;
  for (const output of task.outputs) {
    signal?.throwIfAborted();
    const info = await inspectProjectPath(projectRoot, output, 'output', task.id);
    if (info) {
      await rm(join(projectRoot, output), { force: true });
      removed += 1;
    }
  }
  return removed;
}
