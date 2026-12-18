# Changelog

## 0.1.0

- JSON project configuration with task validation, path normalization, output ownership, and generated-input dependency checks.
- Deterministic dependency graph, cycle reporting, topological ordering, and transitive traversal.
- SHA-256 input and task fingerprints with persistent local metadata and artifact verification.
- Incremental planning with explanations, dependency-aware invalidation, and selective rebuilds.
- Bounded parallel scheduling, direct child process execution, failure propagation, and cancellation.
- CLI commands for build, plan, status, graph, and clean, including task selection and forced rebuilds.
- Reproducible library and report example projects, isolated end-to-end tests, a baseline benchmark, and Windows and Linux CI configuration.

The supported execution model, verification results, and future development are documented in the [README](README.md).
