# Changelog

All notable changes to **SF5 Commands (`code-ext-commands`)** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-27

### Added
- **Modular Command Registry Architecture** (`src/core/` & `src/commands/`):
  - Added `CommandRegistry`, `defineCommand(...)`, `CommandContext`, and `ExtensionServices` so new commands register in one place with duplicate/empty ID validation, tag filtering, timing logs, top-level error boundaries (`Show Output` recovery), and clean disposal.
  - Added `scripts/verify-manifest.mjs` (`pnpm run verify:manifest`) to enforce 1-to-1 sync between registered commands in `src/commands/` and `package.json` `contributes.commands`.
- **Multi-Repo Git Commands** (`SF5 Commands: Pull All Repos` & `SF5 Commands: Pull (Rebase) All Repos`):
  - Discovers all Git repositories in the workspace via `vscode.git` (with folder fallback and disambiguated display names).
  - Provides an interactive QuickPick combining branches across all workspace repositories, supporting fuzzy search, typing custom or `<remote>/<branch>` names, live `git fetch --all --prune` refresh (`$(sync)` button), and a **Current branch in each repo** shortcut.
  - Pulls `origin/<branch>` (or configured remote) into its tracking local branch: runs native `git pull [--rebase] <remote> <branch>` when checked out, or atomically fast-forwards the tracking local branch via `git update-ref` when on another branch without disturbing `HEAD` or the working tree.
  - Handles linked worktrees cleanly when open in the same batch, continues pulling across available repos when some repos lack the branch, and reports unavailable/failed repos via notifications, the `SF5 Commands` output channel, and a one-click **Create Local Branches** action for remote-only repos.
  - Added configuration settings: `sf5Commands.git.concurrency`, `sf5Commands.git.defaultRemote`, `sf5Commands.git.createLocalBranchIfMissing`, and `sf5Commands.git.autoStash`.
- **Build, Test & Code - SF5 Packaging Tooling**:
  - Configured `esbuild` bundling, TypeScript strict typechecking, Vitest unit + real multi-repo Git integration tests (`17` tests), `.vscode/launch.json` debugging, and `scripts/install-sf5.mjs` (`pnpm run install:sf5`) for one-step `.vsix` packaging and installation into Code - SF5.

[Unreleased]: https://github.com/stagefright5/code-ext-commands/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/stagefright5/code-ext-commands/releases/tag/v0.1.0
