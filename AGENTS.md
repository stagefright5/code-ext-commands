# Agent & Contributor Guide

## Architecture
- All extension commands are declared using `defineCommand(...)` under `src/commands/<domain>/` and wired into `commandModules` in `src/commands/index.ts`.
- Keep pure business logic (e.g. `src/core/registry.ts`, `src/services/git/gitOperations.ts`) free of direct `vscode` runtime imports so it remains unit- and integration-testable under Vitest.
- Every command registered in `src/commands/index.ts` must have a matching `contributes.commands` entry in `package.json` (`id`, `title`, and `category`).

## Verification
Before committing or releasing changes, run:
```bash
pnpm run check
```
This runs `typecheck`, `verify:manifest`, `test` (unit + real multi-repo Git integration tests), and `build`.

To package and install into Code - SF5:
```bash
pnpm run install:sf5
```

## Changelog Policy
- Maintain `CHANGELOG.md` in [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/) format following [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
- Record every user-visible addition, change, fix, or removal under `## [Unreleased]` as changes are made.
- When bumping `version` in `package.json`, move `## [Unreleased]` items into a dated `## [X.Y.Z] - YYYY-MM-DD` section and update the compare/tag links at the bottom of `CHANGELOG.md`.
