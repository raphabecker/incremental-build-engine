# Verification and performance

## Automated verification

Run the full suite from the project root with Node.js 22.18.0 or newer. For a clean checkout without development dependencies, use `node scripts/run-tests.mjs` (or `npm run test:offline`). The tests exercise the source CLI and do not contact a package registry.

With development dependencies installed, verify the compiled CLI and static typing as well:

```sh
npm run typecheck
npm test
npm run build
```

The original 0.1.0 release verification on Windows x64 using Node.js v24.23.0 and npm 11.21.3 passed 79 tests, with zero failures, cancelled tests, or skipped tests. Type checking and production compilation also passed. The GitHub Actions workflow now covers both the no-install and compiled test paths on Windows and Linux at Node.js 22.18.0 and 24.

The compatibility update was verified locally on Linux x64 with Node.js v22.18.0 and v24.24.0. The source suite passed all 84 tests on each runtime from a checkout without `node_modules` or `dist`. With development dependencies installed, type checking, production compilation, and the 84-test compiled suite also passed on both runtimes. The source benchmark on Node.js v22.18.0 verified the clean, unchanged, and single-input-edit execution counts across all three trials.

| Area | Evidence |
| --- | --- |
| Configuration and graph | `test/unit/config.test.ts` and `task-graph.test.ts` cover invalid definitions, ownership and generated-input dependencies, cycles, deterministic topological ordering, transitive reachability, and a deep graph. |
| Hashing and persistence | `hashing.test.ts` and `task-cache.test.ts` cover SHA-256 bytes, declaration permutations, input additions, edits and deletions, configuration and dependency changes, restricted environment inheritance, persistent records, metadata corruption, missing outputs, and independent cache writes. |
| Invalidation and scheduling | `build-planner.test.ts`, `build-scheduler.test.ts`, and `task-executor.test.ts` cover selective rebuilding, joins, cache reuse after repair, concurrency bounds, propagated failures, blocked tasks, child process capture, exit codes, and interruption. |
| CLI | `cli.test.ts` exercises all commands, selection, force, cleanup, exit codes, and validation. |
| End-to-end | `test/integration/build.e2e.test.ts` runs the source or compiled CLI in isolated temporary projects and compares incremental outputs with fresh clean outputs byte for byte, including file permission bits. It verifies repair, recovery after corrupt metadata, omitted and failed outputs, and interrupted execution. |

On Windows, the CLI interruption test emits SIGINT inside the CLI process because Windows process termination through Node's `kill` API cannot deliver a catchable SIGINT. On POSIX, the test sends SIGINT to the running CLI process. Both paths verify exit status 130, missing success metadata for the interrupted task, prevention of dependent execution, and lock release. The scheduler tests additionally exercise native child termination.

## Baseline benchmark

```sh
npm run benchmark
```

To run the benchmark without installing packages, use `node scripts/benchmark.mjs --source`. The timings below describe the original compiled baseline; source CLI startup and changes to the execution environment may affect subsequent measurements.

The script creates an isolated deterministic graph of 28 tasks, comprising 24 independent leaf tasks, three aggregators, and a final aggregate. Each leaf reads a 32 KiB input. Tasks compute SHA-256 summaries and write local outputs. Concurrency is four. The script verifies the expected execution and skip counts for each phase and reports three trials, using their median rather than elapsed compilation time. Each measured phase includes CLI startup, planning, content verification, scheduling, and any child process execution.

The baseline was measured on Windows x64, using Node.js v24.23.0 with 16 available logical CPUs.

| Phase | Executed | Skipped | Trial durations (ms) | Median (ms) |
| --- | ---: | ---: | ---: | ---: |
| Clean build | 28 | 0 | 675.2, 652.3, 667.7 | 667.7 |
| Unchanged build | 0 | 28 | 86.8, 136.9, 87.5 | 87.5 |
| Single input edit | 3 | 25 | 246.9, 243.7, 249.7 | 246.9 |

The workload demonstrates the cost of local verification and the reduction in child-process launches when cached work remains valid. The results depend on hardware, filesystem performance, process startup cost, and task duration. This is a small reproducible baseline. Large-scale graph, scheduling, and distributed performance measurements remain future work.
