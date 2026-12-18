# Incremental Build Engine

Incremental Build Engine is a standalone local build tool for projects that declare task inputs, outputs, and dependencies. Version 0.1.0 analyzes the task graph, detects content changes, reuses verified artifacts, and executes independent tasks concurrently. It uses TypeScript, Node.js 22.18.0 or newer, and native Node.js APIs, with zero third-party runtime dependencies.

## Quick start

Use Node.js 22.18.0 or newer. From the repository root, run the TypeScript CLI directly using Node's native type stripping. This works without npm installation, a compiler, or network access.

```sh
node src/cli/main.ts --help
```

Build the reports example twice to observe cache reuse.

```sh
node src/cli/main.ts build --config examples/reports/build.json
node src/cli/main.ts build --config examples/reports/build.json
node src/cli/main.ts status --config examples/reports/build.json
```

The first build generates `examples/reports/dist/report.md`. The second reuses all verified results. Change a quantity in `examples/reports/data/sales.json`, then run the same build command to rebuild the sales summary and report while reusing the stock summary.

The library example stages two independent JavaScript modules and produces a package manifest and checksums in `examples/library/dist/`.

```sh
node src/cli/main.ts graph --config examples/library/build.json
node src/cli/main.ts build package --config examples/library/build.json --jobs 2
```

## CLI commands

Run `node src/cli/main.ts <command> [task ...] [options]` or `npm run ibe:offline -- <command> [task ...] [options]`. After compiling, `node dist/cli/main.js` and `npm run ibe --` are also available.

| Command | Behavior |
| --- | --- |
| `build` | Execute required tasks and report execution, skipped tasks, failures, and blocked tasks. |
| `plan` | Show whether tasks will run, skip, or wait for prerequisite results. |
| `status` | Show current task validity as up-to-date, dirty, or pending. |
| `graph` | List tasks in topological order with their direct prerequisites. |
| `clean` | Remove declared output files and cache records. |

The default configuration is `build.json` in the current directory. Specify another file with `--config <path>` (`-c`). Task names select the tasks and their prerequisite closure for build, plan, status, and graph. Clean affects only the explicitly selected tasks, or all declared tasks and cache records when invoked without task names.

Use `--jobs <number>` (`-j`) to override build concurrency and `--force` (`-f`) to rebuild the entire selected closure. Successful commands exit with code 0. Build failures and invalid commands exit with code 1. An interrupted build exits with code 130 for SIGINT or 143 for SIGTERM.

## Configuration

Define tasks in a JSON file at the project root. Each task has a unique `id` and a `command`. The `args`, `inputs`, `outputs`, and `dependsOn` arrays and the `env` object are optional. `maxParallel` is a positive integer and defaults to one worker.

```json
{
  "maxParallel": 2,
  "tasks": [
    {
      "id": "compile",
      "command": "node",
      "args": ["scripts/compile.mjs"],
      "inputs": ["scripts/compile.mjs", "src"],
      "outputs": ["dist/app.js"],
      "env": { "BUILD_MODE": "production" }
    },
    {
      "id": "package",
      "command": "node",
      "args": ["scripts/package.mjs"],
      "inputs": ["scripts/package.mjs", "dist/app.js"],
      "outputs": ["dist/package.zip"],
      "dependsOn": ["compile"]
    }
  ]
}
```

Input and output paths are relative to the configuration file's directory. Inputs can be files or directories. Each output must name a file owned by one task. Use portable filenames and declare paths outside the reserved `.incremental-build` directory. The loader accepts missing paths and rejects paths that traverse existing symlinks or junctions.

| Field | Meaning | Default |
| --- | --- | --- |
| `tasks` | Non-empty array of task definitions | Required |
| `maxParallel` | Positive safe integer limiting simultaneous tasks | `1` |
| `id` | Case-sensitive task name beginning with an ASCII letter or digit, followed by letters, digits, dots, underscores, or hyphens | Required |
| `command` | Executable name or path | Required |
| `args` | Ordered array of command arguments, passed individually | `[]` |
| `inputs` | Declared file or directory paths, recursively fingerprinted | `[]` |
| `outputs` | Expected regular file paths | `[]` |
| `dependsOn` | IDs of direct prerequisites | `[]` |
| `inheritEnv` | Optional list of inherited variable names, in addition to `PATH` and Windows `SystemRoot` | Inherit all |
| `env` | String-valued environment overrides for the task | `{}` |

Use `dependsOn` to list the tasks that must complete first, including tasks that produce any of your task's inputs. The loader checks that every producer of a declared generated input is a direct or transitive prerequisite. Output paths cannot overlap each other or a task's own inputs. Task declarations can appear in any order. The loader rejects cycles and lists the tasks in the cycle so you can identify the dependencies to change.

## Fingerprints and cache

The engine fingerprints file contents with SHA-256. Input snapshots include relative paths, file types, permissions, and missing paths. Task keys also include the task configuration, dependency results, project directory, Node.js version, platform, architecture, and effective environment. Declare scripts, lockfiles, and other files that can affect a task's output as inputs.

By default, tasks inherit the full process environment and changes to any effective variable can invalidate their cache. Set `inheritEnv` to a list of the variable names a task needs (or `[]` when none are needed beyond executable lookup and process startup). `PATH` and, on Windows, `SystemRoot` are inherited when present. Explicit `env` overrides are always applied. Variables that are not selected are not passed to the child process, so excluding unrelated variables does not hide a change in inputs visible to the task. Both the examples and benchmark use restricted inheritance.

The local cache stores one versioned record per task in `.incremental-build/`. It writes successful results after verifying the expected outputs. Cached artifacts stay at their declared paths, where the engine can verify their contents before reuse. Missing or invalid metadata is a cache miss.

## Incremental planning

The planner evaluates the selected tasks and their prerequisites in topological order. It explains each decision using cache availability, changes to the task fingerprint, or the state of its expected outputs.

When a prerequisite needs to run, the planner defers its dependents until their prerequisite results are available. If a task repairs an artifact and reproduces the previous task and output fingerprints, its dependents can still reuse their cached results.

## Task execution

The scheduler dispatches ready tasks in task ID order up to `maxParallel`. A failed task blocks its dependents while independent tasks continue. Before rebuilding a task, the engine invalidates its previous cache record and removes its declared outputs. A successful command must recreate those outputs before the engine records success.

Commands run directly with their declared arguments and the project root as the working directory. On Windows, use an executable or an interpreter such as `node` for scripts. Use trusted project commands only. They run with the current user's permissions and can access the filesystem and network without isolation. The executor captures UTF-8 standard output and standard error, exit status, and elapsed time.

The scheduler accepts an `AbortSignal`. Cancellation stops scheduling and terminates the direct child processes. Commands that start descendants are responsible for their cleanup. A project lock allows one build at a time. After abrupt termination, remove the empty `.incremental-build/build.lock` directory once you confirm the project has no active build.

## Supported build contract

The engine supports deterministic commands that read their declared inputs and prerequisite results, write their owned outputs, and finish all work before exiting. Declare configuration files, scripts, dependency lockfiles, and other relevant toolchain inputs. Keep external executable versions stable and keep inputs and the execution environment stable during a build. A task with no declared outputs is eligible for cache reuse based on its fingerprint alone.

The initial release uses static dependencies, content verification, and metadata-only local caching. Output permissions participate in fingerprints, and artifact reuse requires the files to remain available in the project. Relocating a project, changing the command environment, or changing Node.js versions can invalidate task keys. File hashing incurs filesystem I/O even on unchanged builds. Read-only `plan` and `status` reflect a snapshot of the project and are best run between builds.

Build reproducibility is verified for deterministic fixtures under the supported contract. Commands that read undeclared inputs, use nondeterministic data, mutate other tasks' outputs, or continue working after exit require additional controls for reproducible results.

See [Architecture](docs/architecture.md) for the implementation and failure model, [Verification and performance](docs/verification.md) for measured results, and [Roadmap](docs/roadmap.md) for future work.

## Development

Run the full test suite and benchmark directly from a fresh checkout, without dependencies or network access:

```sh
node scripts/run-tests.mjs
node scripts/benchmark.mjs --source
```

The equivalent npm commands are `npm run test:offline` and `npm run benchmark:offline`. Native type stripping executes TypeScript but does not perform static type checking.

For type checking and compiled JavaScript verification, use npm to install the development dependencies (requires a populated npm cache or registry access), then run:

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run benchmark
```

The compiler emits JavaScript and source maps into `dist/`. `npm test` compiles the CLI, runs TypeScript unit tests, and exercises the compiled CLI through isolated end-to-end fixtures. The GitHub Actions workflow checks both the no-install and compiled test paths on Linux and Windows with Node.js 22.18.0 and 24. Development dependencies are pinned by the lockfile, and compilation and type checking can run offline after installation.

Release changes and supported scope are recorded in [CHANGELOG.md](CHANGELOG.md).

## License

Licensed under the MIT License. See [LICENSE](LICENSE).
