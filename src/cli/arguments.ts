import { parseArgs } from 'node:util';

export type Command = 'build' | 'plan' | 'clean' | 'graph' | 'status';

export type Invocation = { readonly command: 'help' } | { readonly command: 'version' } | {
  readonly command: Command;
  readonly config: string;
  readonly targets?: readonly string[];
  readonly maxParallel?: number;
  readonly force: boolean;
};

export const usage = `Usage: ibe <command> [task ...] [options]

Commands
  build   Execute required tasks and reuse verified cached results
  plan    Explain which tasks will run, skip, or wait
  clean   Remove declared outputs and their cache records
  graph   List tasks and their direct prerequisites
  status  Check current task and artifact validity

Options
  -c, --config <path>  Configuration file (default build.json)
  -j, --jobs <number>  Override maxParallel for build
  -f, --force          Rebuild all selected tasks and their prerequisites
  -h, --help           Display usage
  -v, --version        Display version
`;

export function parseInvocation(args: readonly string[]): Invocation {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      jobs: { type: 'string', short: 'j' },
      force: { type: 'boolean', short: 'f' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.version) return { command: 'version' };
  if (values.help || args.length === 0) return { command: 'help' };

  const [command, ...targets] = positionals;
  if (command !== 'build' && command !== 'plan' && command !== 'clean' && command !== 'graph' && command !== 'status') {
    throw new Error(command === undefined ? 'A command is required' : `Unknown command ${JSON.stringify(command)}`);
  }
  if (command !== 'build' && (values.jobs !== undefined || values.force)) {
    throw new Error('--jobs and --force are only supported by build');
  }
  const config = values.config ?? 'build.json';
  if (config.trim() === '') throw new Error('--config requires a file path');

  let maxParallel: number | undefined;
  if (values.jobs !== undefined) {
    maxParallel = Number(values.jobs);
    if (!/^\d+$/u.test(values.jobs) || !Number.isSafeInteger(maxParallel) || maxParallel < 1) {
      throw new Error('--jobs must be a positive safe integer');
    }
  }
  return {
    command,
    config,
    force: values.force ?? false,
    ...(targets.length === 0 ? {} : { targets }),
    ...(maxParallel === undefined ? {} : { maxParallel }),
  };
}
