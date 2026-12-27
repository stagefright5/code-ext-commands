import * as vscode from 'vscode';
import { defineCommand, type CommandContext } from '../../core/command';
import type {
  AggregatedBranch,
  GitRunner,
  PullMode,
  PullTargetRequest,
  RepoBranchSnapshot,
  WorkspaceRepo,
} from '../../services/git';
import { buildPullNotification, formatPullSummaryLines } from './pullSummary';

export type PullCommandArg =
  | string
  | {
      readonly branch?: string;
      readonly remote?: string;
      readonly current?: boolean;
    };

interface BranchQuickPickItem extends vscode.QuickPickItem {
  readonly itemKind: 'current' | 'branch' | 'custom' | 'separator';
  readonly branchName?: string;
  readonly explicitRemote?: string;
}

const REFRESH_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('sync'),
  tooltip: 'Fetch remotes across all repos to refresh branches',
};

function formatCompactNames(repos: readonly WorkspaceRepo[], max = 4): string {
  const shown = repos.slice(0, max).map((r) => r.name);
  const rest = repos.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} +${rest} more` : shown.join(', ');
}

function buildBranchItem(
  branch: AggregatedBranch,
  totalRepos: number,
): BranchQuickPickItem {
  const trackingCount = branch.trackingRepos.length;
  const remoteOnlyCount = branch.remoteOnlyRepos.length;
  const activeCount = branch.activeRepos.length;

  const descParts: string[] = [];
  if (trackingCount > 0) {
    descParts.push(`${trackingCount}/${totalRepos} tracking`);
  }
  if (remoteOnlyCount > 0) {
    descParts.push(`${remoteOnlyCount} remote-only`);
  }
  if (trackingCount === 0 && remoteOnlyCount === 0 && branch.localOnlyRepos.length > 0) {
    descParts.push(`${branch.localOnlyRepos.length} local-only`);
  }
  if (activeCount > 0) {
    descParts.push(`active in ${activeCount}`);
  }
  if (branch.remotes.length > 0 && !(branch.remotes.length === 1 && branch.remotes[0] === 'origin')) {
    descParts.push(branch.remotes.join(', '));
  }

  const detailParts: string[] = [];
  if (trackingCount > 0) {
    detailParts.push(`Tracking: ${formatCompactNames(branch.trackingRepos)}`);
  }
  if (remoteOnlyCount > 0) {
    detailParts.push(`Remote-only: ${formatCompactNames(branch.remoteOnlyRepos)}`);
  }
  if (branch.localOnlyRepos.length > 0 && trackingCount === 0 && remoteOnlyCount === 0) {
    detailParts.push(`Local: ${formatCompactNames(branch.localOnlyRepos)}`);
  }
  if (branch.missingRepos.length > 0 && branch.missingRepos.length < totalRepos) {
    detailParts.push(`Not in: ${formatCompactNames(branch.missingRepos, 3)}`);
  }

  return {
    itemKind: 'branch',
    branchName: branch.name,
    label: `$(git-branch) ${branch.name}`,
    description: descParts.join(' · '),
    detail: detailParts.join('  |  '),
  };
}

function buildCurrentBranchItem(snapshots: readonly RepoBranchSnapshot[]): BranchQuickPickItem {
  const previews = snapshots
    .slice(0, 4)
    .map((s) => `${s.repo.name} (${s.currentBranch ?? 'detached'})`);
  const rest = snapshots.length - previews.length;
  const detail = rest > 0 ? `${previews.join(', ')} +${rest} more` : previews.join(', ');

  return {
    itemKind: 'current',
    label: '$(repo-pull) Current branch in each repo',
    description: `Pull each repo's checked-out branch (${snapshots.length} repo${snapshots.length === 1 ? '' : 's'})`,
    detail,
  };
}

async function promptForPullTarget(
  ctx: CommandContext,
  runner: GitRunner,
  repos: readonly WorkspaceRepo[],
  mode: PullMode,
  concurrency: number,
): Promise<{ request: PullTargetRequest; snapshots: RepoBranchSnapshot[] } | undefined> {
  const quickPick = vscode.window.createQuickPick<BranchQuickPickItem>();
  const opTitle = mode === 'rebase' ? 'Pull (Rebase) All Repos' : 'Pull All Repos';
  quickPick.title = `${opTitle} (${repos.length} repo${repos.length === 1 ? '' : 's'})`;
  quickPick.placeholder = `Scanning branches across ${repos.length} repo${repos.length === 1 ? '' : 's'}...`;
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;
  quickPick.ignoreFocusOut = false;
  quickPick.buttons = [REFRESH_BUTTON];
  quickPick.busy = true;

  let snapshots: RepoBranchSnapshot[] = [];
  let aggregated: AggregatedBranch[] = [];
  let knownRemotes = new Set<string>(['origin']);
  let currentBranchItem: BranchQuickPickItem | undefined;
  let branchItems: BranchQuickPickItem[] = [];
  let disposed = false;

  const rebuildItems = () => {
    if (disposed) {
      return;
    }

    const typed = quickPick.value.trim();
    const items: BranchQuickPickItem[] = [];

    if (typed.length === 0) {
      if (currentBranchItem) {
        items.push(currentBranchItem);
      }
      if (branchItems.length > 0) {
        items.push({
          itemKind: 'separator',
          label: `Branches across all ${repos.length} repo${repos.length === 1 ? '' : 's'} (${aggregated.length})`,
          kind: vscode.QuickPickItemKind.Separator,
        });
      }
      items.push(...branchItems);
    } else {
      items.push(...branchItems);

      const parsed = ctx.services.git.parseQuery(typed, knownRemotes);
      const exactExists =
        !parsed.explicitRemote &&
        aggregated.some((b) => b.name === parsed.branchName);

      if (parsed.branchName && !exactExists) {
        const displayRef = parsed.explicitRemote
          ? `${parsed.explicitRemote}/${parsed.branchName}`
          : parsed.branchName;

        items.push({
          itemKind: 'custom',
          branchName: parsed.branchName,
          explicitRemote: parsed.explicitRemote,
          label: `$(cloud-download) Pull "${displayRef}" across all repos`,
          description: 'Typed branch name',
          detail: `Pull "${displayRef}" into its tracking local branch on every repo that has it`,
          alwaysShow: true,
        });
      }

      if (currentBranchItem && 'current'.includes(typed.toLowerCase())) {
        items.push(currentBranchItem);
      }
    }

    quickPick.items = items;
  };

  let pendingLoad: Promise<void> = Promise.resolve();

  const loadSnapshots = async (fetchFirst: boolean) => {
    quickPick.busy = true;
    quickPick.placeholder = fetchFirst
      ? `Fetching remotes across ${repos.length} repo${repos.length === 1 ? '' : 's'}...`
      : `Scanning branches across ${repos.length} repo${repos.length === 1 ? '' : 's'}...`;

    try {
      if (fetchFirst) {
        const fetchResults = await ctx.services.git.fetchAll(runner, repos, concurrency);
        const failedFetches = fetchResults.filter((r) => !r.ok);
        if (failedFetches.length > 0) {
          ctx.output.warn(
            `[git] Fetch warnings during refresh: ${failedFetches
              .map((f) => `${f.repo.name} (${f.error})`)
              .join('; ')}`,
          );
        }
      }

      snapshots = await ctx.services.git.inspectAll(runner, repos, concurrency);
      aggregated = ctx.services.git.aggregateBranches(snapshots);
      knownRemotes = new Set<string>(['origin']);
      for (const snap of snapshots) {
        for (const r of snap.remotes) {
          knownRemotes.add(r);
        }
      }

      currentBranchItem = buildCurrentBranchItem(snapshots);
      branchItems = aggregated.map((branch) => buildBranchItem(branch, repos.length));

      if (!disposed) {
        quickPick.placeholder = `Type a branch name to search across all ${repos.length} repo${repos.length === 1 ? '' : 's'}...`;
        rebuildItems();
      }
    } finally {
      if (!disposed) {
        quickPick.busy = false;
      }
    }
  };

  const selection = await new Promise<PullTargetRequest | undefined>((resolve) => {
    let settled = false;
    const finish = (value: PullTargetRequest | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      disposed = true;
      quickPick.dispose();
      resolve(value);
    };

    quickPick.onDidChangeValue(() => {
      rebuildItems();
    });

    quickPick.onDidTriggerButton((button) => {
      if (button === REFRESH_BUTTON && !quickPick.busy) {
        pendingLoad = loadSnapshots(true);
      }
    });

    quickPick.onDidAccept(() => {
      const active = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
      if (active) {
        if (active.itemKind === 'current') {
          finish({ kind: 'current' });
          return;
        }
        if ((active.itemKind === 'branch' || active.itemKind === 'custom') && active.branchName) {
          finish({
            kind: 'branch',
            branchName: active.branchName,
            explicitRemote: active.explicitRemote,
            checkRemoteIfUncached: active.itemKind === 'custom',
          });
          return;
        }
      }

      const raw = quickPick.value.trim();
      if (raw) {
        const parsed = ctx.services.git.parseQuery(raw, knownRemotes);
        if (parsed.branchName) {
          finish({
            kind: 'branch',
            branchName: parsed.branchName,
            explicitRemote: parsed.explicitRemote,
            checkRemoteIfUncached: true,
          });
          return;
        }
      }

      finish(undefined);
    });

    quickPick.onDidHide(() => {
      finish(undefined);
    });

    quickPick.show();
    pendingLoad = loadSnapshots(false);
  });

  if (!selection) {
    return undefined;
  }

  await pendingLoad;
  if (snapshots.length === 0) {
    snapshots = await ctx.services.git.inspectAll(runner, repos, concurrency);
  }

  return { request: selection, snapshots };
}

function parseProgrammaticArg(
  ctx: CommandContext,
  arg: PullCommandArg,
  snapshots: readonly RepoBranchSnapshot[],
): PullTargetRequest | undefined {
  const knownRemotes = new Set<string>(['origin']);
  for (const snap of snapshots) {
    for (const r of snap.remotes) {
      knownRemotes.add(r);
    }
  }

  if (typeof arg === 'string') {
    const parsed = ctx.services.git.parseQuery(arg, knownRemotes);
    if (!parsed.branchName) {
      return undefined;
    }
    return {
      kind: 'branch',
      branchName: parsed.branchName,
      explicitRemote: parsed.explicitRemote,
      checkRemoteIfUncached: true,
    };
  }

  if (arg.current) {
    return { kind: 'current' };
  }

  if (arg.branch) {
    const parsed = ctx.services.git.parseQuery(arg.branch, knownRemotes);
    if (!parsed.branchName) {
      return undefined;
    }
    return {
      kind: 'branch',
      branchName: parsed.branchName,
      explicitRemote: arg.remote ?? parsed.explicitRemote,
      checkRemoteIfUncached: true,
    };
  }

  return undefined;
}

async function runPullAllRepos(
  ctx: CommandContext,
  mode: PullMode,
  arg?: PullCommandArg,
): Promise<void> {
  const settings = ctx.services.git.getSettings();
  const { repos, runner } = await ctx.services.git.discoverRepositories();

  if (repos.length === 0) {
    void vscode.window.showWarningMessage(
      'No Git repositories found in the current workspace.',
    );
    return;
  }

  let request: PullTargetRequest | undefined;
  let snapshots: RepoBranchSnapshot[];

  if (arg !== undefined) {
    snapshots = await ctx.services.git.inspectAll(runner, repos, settings.concurrency);
    request = parseProgrammaticArg(ctx, arg, snapshots);
    if (!request) {
      void vscode.window.showWarningMessage('Invalid branch argument provided.');
      return;
    }
  } else {
    const picked = await promptForPullTarget(
      ctx,
      runner,
      repos,
      mode,
      settings.concurrency,
    );
    if (!picked) {
      return;
    }
    request = picked.request;
    snapshots = picked.snapshots;
  }

  const opTitle = mode === 'rebase' ? 'Pull (Rebase) All Repos' : 'Pull All Repos';
  const targetDisplay =
    request.kind === 'current'
      ? 'current branch'
      : request.explicitRemote
        ? `${request.explicitRemote}/${request.branchName}`
        : request.branchName;

  const summary = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `${opTitle}: "${targetDisplay}"`,
      cancellable: true,
    },
    async (progress, token) => {
      const abortController = new AbortController();
      const cancelSub = token.onCancellationRequested(() => {
        abortController.abort();
      });

      progress.report({
        message: `0/${snapshots.length} repos...`,
      });

      try {
        return await ctx.services.git.pullAll(runner, snapshots, request, {
          mode,
          defaultRemote: settings.defaultRemote,
          createLocalBranchIfMissing: settings.createLocalBranchIfMissing,
          autoStash: settings.autoStash,
          concurrency: settings.concurrency,
          signal: abortController.signal,
          onRepoComplete: (result, completed, total) => {
            progress.report({
              increment: (1 / total) * 100,
              message: `${completed}/${total} (${result.repo.name})`,
            });
          },
        });
      } finally {
        cancelSub.dispose();
      }
    },
  );

  for (const line of formatPullSummaryLines(summary)) {
    ctx.output.info(line);
  }

  const notification = buildPullNotification(summary);
  const actions: string[] = ['Show Details'];
  const createActionLabel = notification.offerCreateTrackingBranches
    ? `Create Local Branch${notification.remoteOnlyCount === 1 ? '' : 'es'} (${notification.remoteOnlyCount})`
    : undefined;

  if (createActionLabel) {
    actions.unshift(createActionLabel);
  }

  const chosen =
    notification.severity === 'error'
      ? await vscode.window.showErrorMessage(notification.message, ...actions)
      : notification.severity === 'warning'
        ? await vscode.window.showWarningMessage(notification.message, ...actions)
        : await vscode.window.showInformationMessage(notification.message, ...actions);

  if (chosen === 'Show Details') {
    ctx.output.show(true);
    return;
  }

  if (createActionLabel && chosen === createActionLabel) {
    const targets = summary.remoteOnly
      .filter((r) => r.remoteOnly !== undefined)
      .map((r) => ({
        repo: r.repo,
        remote: r.remoteOnly!.remote,
        remoteBranch: r.remoteOnly!.remoteBranch,
      }));

    const createdResults = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Creating local tracking branches (${targets.length} repo${targets.length === 1 ? '' : 's'})...`,
        cancellable: false,
      },
      () => ctx.services.git.createTrackingBranches(runner, targets, settings.concurrency),
    );

    const ok = createdResults.filter((r) => r.status === 'pulled');
    const bad = createdResults.filter((r) => r.status !== 'pulled');

    for (const r of createdResults) {
      ctx.output.info(`[create-tracking] ${r.repo.name}: ${r.message}`);
    }

    if (bad.length === 0) {
      void vscode.window.showInformationMessage(
        `Created local tracking branch on ${ok.length} repo${ok.length === 1 ? '' : 's'}.`,
      );
    } else {
      const action = await vscode.window.showWarningMessage(
        `Created on ${ok.length}/${createdResults.length} repos. Failed on: ${bad.map((b) => b.repo.name).join(', ')}.`,
        'Show Details',
      );
      if (action === 'Show Details') {
        ctx.output.show(true);
      }
    }
  }
}

export const pullAllReposCommand = defineCommand<[PullCommandArg?]>({
  id: 'sf5Commands.git.pullAll',
  title: 'Pull All Repos',
  description:
    'Search for a branch across all workspace repos and pull origin/<branch> into its tracking local branch.',
  tags: ['git', 'multi-repo', 'pull'],
  execute: (ctx, arg) => runPullAllRepos(ctx, 'pull', arg),
});

export const pullRebaseAllReposCommand = defineCommand<[PullCommandArg?]>({
  id: 'sf5Commands.git.pullRebaseAll',
  title: 'Pull (Rebase) All Repos',
  description:
    'Search for a branch across all workspace repos and pull --rebase origin/<branch> into its tracking local branch.',
  tags: ['git', 'multi-repo', 'pull', 'rebase'],
  execute: (ctx, arg) => runPullAllRepos(ctx, 'rebase', arg),
});
