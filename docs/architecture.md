# Architecture

Incremental Build Engine organizes local build work around a static directed acyclic graph. A task owns its output files and declares files, directories, and prerequisite tasks that can affect its result. The central invariant is that a task may supply a reusable result only when its task fingerprint and all declared artifacts match a previously successful execution.

## Component boundaries

| Module | Responsibility |
| --- | --- |
| `src/config` | Load JSON, normalize project-relative paths, validate file ownership and dependencies. |
| `src/graph` | Store forward and reverse edges and implement deterministic graph algorithms. |
| `src/hashing` | Snapshot declared inputs and outputs and assemble task fingerprints. |
| `src/cache` | Validate, persist, invalidate, and verify task records and coordinate the project lock. |
| `src/planner` | Explain task validity and decide when verified prerequisite results permit reuse. |
| `src/scheduler` | Dispatch ready tasks within the concurrency limit and publish terminal outcomes. |
| `src/executor` | Start child processes, capture execution results, and remove declared artifacts safely. |
| `src/cli` | Parse commands, orchestrate the modules, handle interruption, and report results. |

## Graph construction and ownership

The configuration loader establishes the project root from the configuration file's real directory. Paths are normalized to forward-slash relative paths, with portable file names and conservative case-insensitive collision checks. Existing symlinks, junctions, and unsupported file types are rejected in declared paths and discovered input trees.

Task IDs and dependency lists are validated. Each output path has a single owner, and a task cannot consume an overlapping path that it owns. The loader indexes output paths and their parent directories to identify consumers of generated files and requires a dependency path from each consumer to its producer. Prerequisites must be explicit, including when the relationship is transitive.

`TaskGraph` builds sorted forward and reverse adjacency lists. It performs an iterative depth-first traversal with active and completed task sets. Encountering an active prerequisite produces a closed cycle path. Completing a node appends it to topological order, guaranteeing that every prerequisite appears before its dependents. Sorted IDs and edges make the result independent of input declaration order. After sorting, traversal takes linear time in the number of nodes and edges. Reachability traversals follow either adjacency list for prerequisite closure or downstream invalidation.

## Fingerprint composition

Files are read as streams and hashed with SHA-256. A deterministic sorted input snapshot includes relative paths, file types, permission bits, content digests, and markers for missing explicitly declared paths. Directory entries capture membership, including empty directories. This makes file additions, edits, deletions, and renames observable without depending on timestamps.

A task key hashes four component digests in a fixed order.

- Configuration includes the task ID, executable, ordered arguments, sorted input and output lists, prerequisite IDs, task environment overrides and, when specified, the inherited variable allowlist.
- Inputs include the canonical input snapshot.
- Dependencies include each direct prerequisite ID, task key, and verified aggregate output digest, sorted by ID.
- Environment includes the project root, Node.js version, platform, architecture, and effective environment entries.

The effective environment is inherited and then overridden by the task. An optional `inheritEnv` allowlist restricts inherited variables before overrides are applied; `PATH` and Windows `SystemRoot` remain inherited when present. By default, all variables are retained. Excluded variables are not supplied to the child process, rather than merely being omitted from the fingerprint. The planner uses the same environment for fingerprinting and for execution. Environment values are represented by hashes in cache metadata.

## Planning and execution

Planning walks the selected prerequisite closure in topological order. With valid prerequisite results, the planner computes a task fingerprint and looks up its previous successful cache record. Changed components are reported in a stable order. A matching key with verified artifacts permits a skip. Missing records, changed components, or invalid artifacts require execution. A prerequisite that needs execution leaves its dependents pending until a successful result becomes available.

The scheduler maintains unfinished prerequisite counts and a ready queue. It dispatches ready IDs lexically up to the requested concurrency limit. When a task finishes, it decrements the counts of selected dependents. A task with any failed or blocked prerequisite becomes blocked. Independent tasks continue. The scheduler evaluates the planner at dispatch time using actual successful prerequisite results, which may come from execution or verified reuse. A repaired artifact with the same task and output fingerprints permits downstream reuse.

Before executing a task, the scheduler invalidates its prior success record and removes its declared output files. The executor uses `spawn` with separate arguments and shell execution disabled. Completion requires a successful exit and verification of every expected output. Missing artifacts or failing commands leave the task without a valid success record. Partial artifacts may remain for diagnostics and are removed before a retry. Only successfully executed or verified skipped tasks satisfy downstream dependencies.

The scheduler returns outcomes in topological order with `executed`, `skipped`, `failed`, `blocked`, and `cancelled` states. The CLI includes elapsed time, command output, planning explanations, and a summary.

## Cache persistence and interruption

The cache is stored in `.incremental-build/` with one JSON record per SHA-256 hash of a task ID. Each record has a schema version, task ID, fingerprint components, aggregate task key, expected output manifest, and aggregate output digest. The reader validates the schema, digest syntax, normalized paths, and internal digest consistency. Missing or malformed records are cache misses.

Records are written through exclusive temporary files and atomically renamed after output verification. This avoids exposing partially written metadata to readers. The cache stores metadata only, with output artifacts remaining at their original locations.

Build and clean acquire an exclusive directory lock in the cache directory. Cancellation stops dispatch and signals active direct child processes, escalating to termination when needed. The scheduler waits for their completion before releasing the lock. An interrupted task's incomplete result cannot become a valid cache entry. A hard process termination can leave temporary metadata or a stale lock directory, which requires manual recovery after confirming that no build is active. Durable execution journals and automated recovery are future work.

## Boundaries of deterministic reuse

The fingerprint is an explicit model of task inputs and environment. The engine relies on declared file access and stable external executable versions. Commands must declare all relevant project files, operate on stable inputs, produce deterministic outputs, and finish writing before they exit. The engine can coordinate direct child processes, while commands that start descendants are responsible for their cleanup.

The engine is intended for trusted local projects. Child commands retain the current user's filesystem and network permissions. Cache verification handles ordinary stale or corrupt local metadata and requires trusted filesystem state. See the [roadmap](roadmap.md) for directions toward stronger verification and distributed execution.
