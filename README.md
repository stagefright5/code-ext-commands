# SF5 Commands (`code-ext-commands`)

An extensible command host extension for **Code - SF5** (and VS Code), structured around a modular **Command Registry** pattern so new commands can be added cleanly with uniform logging, error handling, and manifest verification.

## Commands

### `SF5 Commands: Pull All Repos` (`sf5Commands.git.pullAll`)
### `SF5 Commands: Pull (Rebase) All Repos` (`sf5Commands.git.pullRebaseAll`)

Pulls `origin/<branch>` (or another configured remote) into its tracking local branch across every Git repository in the current workspace:

- **Unified branch search across all repos**: Opens a searchable QuickPick aggregating branches across all workspace repositories (showing how many repos track each branch, which repos have it active, remote-only, or missing).
- **Type any branch name**: Typing filters the combined branch list and also lets you submit a custom branch name (including `<remote>/<branch>` like `origin/release/v2`), even if not yet fetched locally.
- **Live refresh**: Click the `$(sync)` button in the picker title bar to run `git fetch --all --prune` across all repos and refresh the branch list in place.
- **Current branch shortcut**: Select **Current branch in each repo** when the input is empty to pull/rebase each repo's currently checked-out branch.
- **Safe tracking-branch semantics**:
  - If the tracking local branch is **currently checked out** (`HEAD`), runs `git pull [--rebase] <remote> <branch>`.
  - If the tracking local branch is **not checked out**, fetches `<remote>/<branch>` and fast-forwards the tracking local branch atomically (`git update-ref`) without touching `HEAD` or your working tree. If the non-checked-out branch has diverged, it reports the divergence clearly without switching branches.
  - If a repo **does not have that branch** (or has no local tracking branch), the command still pulls all available repos and notifies you which repos could not be pulled (with a **Show Details** button opening the `SF5 Commands` output channel, and a one-click **Create Local Branches** action for remote-only repos).

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `sf5Commands.git.concurrency` | `4` | Max repositories processed in parallel (`1`–`16`). |
| `sf5Commands.git.defaultRemote` | `"origin"` | Preferred remote when a repo has multiple remotes and no explicit remote prefix is given. |
| `sf5Commands.git.createLocalBranchIfMissing` | `false` | Automatically create a local tracking branch (without switching `HEAD`) when `origin/<branch>` exists without a local branch. |
| `sf5Commands.git.autoStash` | `false` | Pass `--autostash` when pulling/rebasing a repo's checked-out branch. |

## Architecture (Registry Pattern)

```text
src/
  extension.ts                # Thin entrypoint: creates services + registry and activates commands
  core/
    command.ts                # CommandDefinition, CommandContext, defineCommand()
    registry.ts               # CommandRegistry (duplicate guard, timing logs, error boundary, disposal)
    services.ts               # ExtensionServices container injected into every command
    logger.ts                 # Logger interface (matches vscode.LogOutputChannel)
  services/
    git/                      # Reusable multi-repo Git engine + vscode.git API adapter
  commands/
    index.ts                  # Central list of command modules wired into CommandRegistry
    git/
      pullAllRepos.ts         # Pull All Repos & Pull (Rebase) All Repos commands
      pullSummary.ts          # Notification & Output Channel formatting
      index.ts                # Exports gitCommands[]
scripts/
  verify-manifest.mjs         # Verifies 1-to-1 sync between registry and package.json contributes.commands
  install-sf5.mjs             # Packages VSIX and installs it into Code - SF5
```

### Adding a Future Command

1. **Define the command** in `src/commands/<domain>/<name>.ts`:

   ```ts
   import * as vscode from 'vscode';
   import { defineCommand } from '../../core/command';

   export const myNewCommand = defineCommand({
     id: 'sf5Commands.workspace.myNewCommand',
     title: 'My New Command',
     description: 'Does something useful across the workspace.',
     tags: ['workspace'],
     async execute(ctx) {
       ctx.output.info('Running my new command');
       vscode.window.showInformationMessage('Done!');
     },
   });
   ```

2. **Export it in a module** (`src/commands/<domain>/index.ts`) and add the module array to `commandModules` in `src/commands/index.ts`.

3. **Declare it in `package.json`** under `contributes.commands`:

   ```json
   {
     "command": "sf5Commands.workspace.myNewCommand",
     "title": "My New Command",
     "category": "SF5 Commands"
   }
   ```

4. **Verify & install**:

   ```bash
   pnpm run check
   pnpm run install:sf5
   ```

   `pnpm run verify:manifest` checks that every registered command ID, title, and category in `src/commands/` matches `package.json` 1-to-1.

## Development & Installation

```bash
pnpm install
pnpm run check        # typecheck + verify:manifest + vitest (real Git integration tests) + esbuild
pnpm run watch        # continuous bundle for F5 Extension Development Host debugging
pnpm run install:sf5  # build prod bundle, package .vsix, install into Code - SF5
```
