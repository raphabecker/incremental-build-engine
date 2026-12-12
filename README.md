# Incremental Build Engine

Incremental Build Engine is a local build tool for projects that declare task inputs, outputs, and dependencies. Its goal is to reuse verified build outputs and run independent tasks concurrently.

The current milestone provides the development setup. Build commands and task configuration are planned for later milestones.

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
