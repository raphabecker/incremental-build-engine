# Future development

The 0.1.0 release implements static dependency graphs, local content-based invalidation, verified metadata caching, and concurrent local execution. Future development can extend these components while testing correctness against clean-build reference results.

## Dependency discovery and graph maintenance

- Discover dependencies first observed during execution, track additions and removals, and rerun affected work when discovered inputs change.
- Maintain affected graph regions incrementally across configuration changes while preserving cycle detection and deterministic ordering.

## Advanced scheduling

- Prioritize the critical path and use adaptive concurrency and resource-aware scheduling.
- Investigate work stealing while preserving dependency completion and failure semantics.

## Distributed execution and caching

- Dispatch independent tasks to worker processes or machines, with handling for unavailable workers, failures, retries, and duplicate results.
- Introduce a distributed content-addressed artifact cache, deduplication, consistency coordination, and integrity verification.

## Recovery and determinism

- Implement durable execution journals and safe recovery of interrupted builds, including partial outputs and abandoned metadata writes.
- Compare repeated task executions under controlled inputs and environment to identify nondeterministic commands.

## Large-scale verification

- Generate realistic graph structures and randomized mutation sequences with reproducible seeds.
- Compare incremental results with an independent clean-build reference implementation.
- Explore graphs of 100,000 nodes and 1,000,000 edges, thousands of mutation scenarios, concurrent workers, and controlled worker or process failures.

These scale targets guide prospective engineering and measurement. The initial release's measured evidence is described in [Verification and performance](verification.md).
