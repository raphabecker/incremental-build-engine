import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';
import type { TaskConfig } from '../types/config.ts';

interface ExecutionOptions {
  readonly cwd: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly signal?: AbortSignal | undefined;
}

export interface ExecutionResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly cancelled: boolean;
  readonly error?: string;
}

export function executeTask(
  task: Pick<TaskConfig, 'command' | 'args'>,
  { cwd, environment, signal }: ExecutionOptions,
): Promise<ExecutionResult> {
  const start = performance.now();
  const emptyResult = { exitCode: null, signal: null, stdout: '', stderr: '', durationMs: 0 };
  if (signal?.aborted) {
    return Promise.resolve({ ...emptyResult, cancelled: true });
  }

  return new Promise((resolve) => {
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(task.command, task.args, {
        cwd,
        env: environment,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ...emptyResult, durationMs: performance.now() - start, cancelled: false, error: String(error) });
      return;
    }

    const stdout: string[] = [];
    const stderr: string[] = [];
    let cancelled = false;
    let error: string | undefined;
    let escalation: NodeJS.Timeout | undefined;

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
    child.on('error', (cause) => { error = cause.message; });

    function discardPipes(): void {
      // Descendants may hold the pipe handles after the direct child has exited.
      child.stdout.destroy();
      child.stderr.destroy();
    }

    function cancel(): void {
      cancelled = true;
      if (child.exitCode !== null || child.signalCode !== null) {
        discardPipes();
        return;
      }
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 1_000);
    }

    child.once('exit', () => {
      clearTimeout(escalation);
      if (cancelled) {
        discardPipes();
      }
    });
    child.once('close', (exitCode, exitSignal) => {
      clearTimeout(escalation);
      signal?.removeEventListener('abort', cancel);
      resolve({
        exitCode,
        signal: exitSignal,
        stdout: stdout.join(''),
        stderr: stderr.join(''),
        durationMs: performance.now() - start,
        cancelled,
        ...(error === undefined ? {} : { error }),
      });
    });
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
