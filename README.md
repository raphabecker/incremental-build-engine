# Incremental Build Engine

Incremental Build Engine is a local build tool for projects that declare task inputs, outputs, and dependencies. Its goal is to reuse verified build outputs and run independent tasks concurrently.

The configuration loader validates task declarations and constructs a dependency graph. The build CLI is planned for a later milestone.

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
