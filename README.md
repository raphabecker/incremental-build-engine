# Incremental Build Engine

Incremental Build Engine is a local build tool for projects that declare task inputs, outputs, and dependencies. Its goal is to reuse verified build outputs and run independent tasks concurrently.

The command-line interface loads task declarations, constructs a dependency graph, and executes incremental builds.

## Quick start

Use Node.js 24 and npm. From the repository root, install the development dependencies and compile the CLI.

```sh
npm ci
npm run build
node dist/cli/main.js --help
```

Build the reports example twice to observe cache reuse.

```sh
node dist/cli/main.js build --config examples/reports/build.json
node dist/cli/main.js build --config examples/reports/build.json
node dist/cli/main.js status --config examples/reports/build.json
```

The first build generates `examples/reports/dist/report.md`. The second reuses all verified results. Change a quantity in `examples/reports/data/sales.json`, then run the same build command to rebuild the sales summary and report while reusing the stock summary.

The library example stages two independent JavaScript modules and produces a package manifest and checksums in `examples/library/dist/`.

```sh
node dist/cli/main.js graph --config examples/library/build.json
node dist/cli/main.js build package --config examples/library/build.json --jobs 2
```

## CLI commands

Run `node dist/cli/main.js <command> [task ...] [options]` or `npm run ibe -- <command> [task ...] [options]`.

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

Use `dependsOn` to list the tasks that must complete first, including tasks that produce any of your task's inputs. Task declarations can appear in any order. The loader rejects cycles and lists the tasks in the cycle so you can identify the dependencies to change.

## Fingerprints and cache

The engine fingerprints file contents with SHA-256. Input snapshots include relative paths, file types, permissions, and missing paths. Task keys also include the task configuration, dependency results, project directory, Node.js version, platform, architecture, and effective environment. Declare scripts, lockfiles, and other files that can affect a task's output as inputs.

The local cache stores one versioned record per task in `.incremental-build/`. It writes successful results after verifying the expected outputs. Cached artifacts stay at their declared paths, where the engine can verify their contents before reuse. Missing or invalid metadata is a cache miss.

## Incremental planning

The planner evaluates the selected tasks and their prerequisites in topological order. It explains each decision using cache availability, changes to the task fingerprint, or the state of its expected outputs.

When a prerequisite needs to run, the planner defers its dependents until their prerequisite results are available. If a task repairs an artifact and reproduces the previous task and output fingerprints, its dependents can still reuse their cached results.

## Task execution

The scheduler dispatches ready tasks in task ID order up to `maxParallel`. A failed task blocks its dependents while independent tasks continue. Before rebuilding a task, the engine invalidates its previous cache record and removes its declared outputs. A successful command must recreate those outputs before the engine records success.

Commands run directly with their declared arguments and the project root as the working directory. On Windows, use an executable or an interpreter such as `node` for scripts. Use trusted project commands. They run with the current user's permissions and can access the filesystem and network. The executor captures UTF-8 standard output and standard error, exit status, and elapsed time.

The scheduler accepts an `AbortSignal`. Cancellation stops scheduling and terminates the direct child processes. Commands that start descendants are responsible for their cleanup. A project lock allows one build at a time. After abrupt termination, remove the empty `.incremental-build/build.lock` directory once you confirm the project has no active build.

## Development

Use Node.js 24 and npm. Install the development dependencies, then type-check, test, and compile the project.

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The test runner uses Node.js to run TypeScript unit tests directly. The compiler emits JavaScript and source maps into `dist/`.

## License

Licensed under the MIT License. See [LICENSE](LICENSE).
