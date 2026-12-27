import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitRunner } from './gitRunner';
import type {
  AggregatedBranch,
  LocalBranchInfo,
  PullAllSummary,
  PullOptions,
  PullRepoResult,
  PullTargetRequest,
  RemoteBranchInfo,
  RepoBranchSnapshot,
  WorkspaceRepo,
} from './types';

const FIELD_SEP = '\x1f';

export interface ParsedBranchQuery {
  readonly branchName: string;
  readonly explicitRemote?: string;
}

type BranchResolution =
  | {
      readonly kind: 'tracked';
      readonly remote: string;
      readonly remoteBranch: string;
      readonly localBranch: LocalBranchInfo;
    }
  | {
      readonly kind: 'no-local-tracking';
      readonly remote: string;
      readonly remoteBranch: string;
      readonly knownOnRemote: boolean;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: string;
    };

/**
 * Given a list of repository root paths, returns shortest unique display names
 * (e.g. "web" when unique, or "packages/web" vs "legacy/web" when basenames collide).
 */
export function disambiguateRepoNames(rootPaths: readonly string[]): Map<string, string> {
  const normalized = rootPaths.map((p) => path.resolve(p));
  const result = new Map<string, string>();
  const segmentsByPath = new Map<string, string[]>();

  for (const p of normalized) {
    const parts = p.split(path.sep).filter(Boolean);
    segmentsByPath.set(p, parts);
  }

  let depth = 1;
  let unresolved = [...normalized];

  while (unresolved.length > 0 && depth <= 8) {
    const groups = new Map<string, string[]>();
    for (const p of unresolved) {
      const parts = segmentsByPath.get(p) ?? [p];
      const label = parts.slice(-depth).join('/');
      const list = groups.get(label) ?? [];
      list.push(p);
      groups.set(label, list);
    }

    const nextUnresolved: string[] = [];
    for (const [label, paths] of groups) {
      if (paths.length === 1) {
        result.set(paths[0]!, label);
      } else {
        nextUnresolved.push(...paths);
      }
    }

    unresolved = nextUnresolved;
    depth += 1;
  }

  for (const p of unresolved) {
    result.set(p, p);
  }

  return result;
}

/**
 * Normalizes a user-supplied branch string (e.g. "main", "origin/main",
 * "origin/feature/x", "refs/remotes/origin/main", "refs/heads/main").
 */
export function parseBranchQuery(
  rawInput: string,
  knownRemotes: ReadonlySet<string>,
): ParsedBranchQuery {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { branchName: '' };
  }

  const sortedRemotes = Array.from(knownRemotes).sort((a, b) => b.length - a.length);

  if (trimmed.startsWith('refs/remotes/')) {
    const rest = trimmed.slice('refs/remotes/'.length);
    for (const remote of sortedRemotes) {
      if (rest.startsWith(`${remote}/`)) {
        return {
          explicitRemote: remote,
          branchName: rest.slice(remote.length + 1),
        };
      }
    }
    const slashIdx = rest.indexOf('/');
    if (slashIdx > 0 && slashIdx < rest.length - 1) {
      return {
        explicitRemote: rest.slice(0, slashIdx),
        branchName: rest.slice(slashIdx + 1),
      };
    }
  }

  if (trimmed.startsWith('refs/heads/')) {
    return { branchName: trimmed.slice('refs/heads/'.length) };
  }

  for (const remote of sortedRemotes) {
    if (trimmed.startsWith(`${remote}/`) && trimmed.length > remote.length + 1) {
      return {
        explicitRemote: remote,
        branchName: trimmed.slice(remote.length + 1),
      };
    }
  }

  return { branchName: trimmed };
}

function parseRemoteRef(
  fullRef: string,
  sortedRemotes: readonly string[],
): { remote: string; branch: string } | undefined {
  const prefix = 'refs/remotes/';
  if (!fullRef.startsWith(prefix)) {
    return undefined;
  }

  const rest = fullRef.slice(prefix.length);
  for (const remote of sortedRemotes) {
    if (rest.startsWith(`${remote}/`) && rest.length > remote.length + 1) {
      return {
        remote,
        branch: rest.slice(remote.length + 1),
      };
    }
  }

  const slashIdx = rest.indexOf('/');
  if (slashIdx > 0 && slashIdx < rest.length - 1) {
    return {
      remote: rest.slice(0, slashIdx),
      branch: rest.slice(slashIdx + 1),
    };
  }

  return undefined;
}

export async function inspectRepoBranches(
  runner: GitRunner,
  repo: WorkspaceRepo,
  signal?: AbortSignal,
): Promise<RepoBranchSnapshot> {
  const [remotesRes, refsRes] = await Promise.all([
    runner.exec(repo.rootPath, ['remote'], { signal }),
    runner.exec(
      repo.rootPath,
      [
        'for-each-ref',
        '--format=%(refname)%1f%(refname:short)%1f%(upstream)%1f%(HEAD)%1f%(symref)',
        'refs/heads',
        'refs/remotes',
      ],
      { signal },
    ),
  ]);

  if (remotesRes.exitCode !== 0 || refsRes.exitCode !== 0) {
    return {
      repo,
      remotes: [],
      localBranches: [],
      remoteBranches: [],
      inspectError: summarizeGitError(
        remotesRes.exitCode !== 0 ? remotesRes.stderr : refsRes.stderr,
        remotesRes.exitCode !== 0 ? remotesRes.stdout : refsRes.stdout,
      ),
    };
  }

  const remotes = remotesRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const sortedRemotes = [...remotes].sort((a, b) => b.length - a.length);
  const localBranches: LocalBranchInfo[] = [];
  const remoteBranches: RemoteBranchInfo[] = [];
  let currentBranch: string | undefined;

  for (const line of refsRes.stdout.split(/\r?\n/)) {
    if (!line) {
      continue;
    }

    const parts = line.split(FIELD_SEP);
    const refname = parts[0] ?? '';
    const shortName = parts[1] ?? '';
    const upstream = parts[2] ?? '';
    const headMarker = parts[3] ?? '';
    const symref = parts[4] ?? '';

    if (refname.startsWith('refs/heads/')) {
      const name = refname.slice('refs/heads/'.length);
      const isCurrent = headMarker === '*';
      if (isCurrent) {
        currentBranch = name;
      }

      const parsedUpstream = upstream ? parseRemoteRef(upstream, sortedRemotes) : undefined;
      localBranches.push({
        name,
        isCurrent,
        upstreamRef: upstream || undefined,
        upstreamRemote: parsedUpstream?.remote,
        upstreamBranch: parsedUpstream?.branch,
      });
    } else if (refname.startsWith('refs/remotes/')) {
      if (symref) {
        // Skip symbolic refs like refs/remotes/origin/HEAD
        continue;
      }

      const parsed = parseRemoteRef(refname, sortedRemotes);
      if (parsed) {
        remoteBranches.push({
          remote: parsed.remote,
          name: parsed.branch,
          fullName: shortName || `${parsed.remote}/${parsed.branch}`,
        });
      }
    }
  }

  return {
    repo,
    remotes,
    currentBranch,
    localBranches,
    remoteBranches,
  };
}

export async function runWithConcurrency<TInput, TOutput>(
  items: readonly TInput[],
  concurrency: number,
  worker: (item: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  if (items.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<TOutput>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]!, current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export async function inspectAllRepos(
  runner: GitRunner,
  repos: readonly WorkspaceRepo[],
  concurrency = 6,
  signal?: AbortSignal,
): Promise<RepoBranchSnapshot[]> {
  return runWithConcurrency(repos, concurrency, (repo) =>
    inspectRepoBranches(runner, repo, signal),
  );
}

export async function fetchAllRepos(
  runner: GitRunner,
  repos: readonly WorkspaceRepo[],
  concurrency = 4,
  signal?: AbortSignal,
): Promise<Array<{ repo: WorkspaceRepo; ok: boolean; error?: string }>> {
  return runWithConcurrency(repos, concurrency, async (repo) => {
    const res = await runner.exec(repo.rootPath, ['fetch', '--all', '--prune'], { signal });
    if (res.exitCode === 0) {
      return { repo, ok: true };
    }
    return {
      repo,
      ok: false,
      error: summarizeGitError(res.stderr, res.stdout),
    };
  });
}

/**
 * Combines branches across all workspace repositories into a unified, searchable list.
 */
export function aggregateBranchesAcrossRepos(
  snapshots: readonly RepoBranchSnapshot[],
): AggregatedBranch[] {
  const branchNames = new Set<string>();

  for (const snap of snapshots) {
    for (const remoteBranch of snap.remoteBranches) {
      branchNames.add(remoteBranch.name);
    }
    for (const localBranch of snap.localBranches) {
      if (localBranch.upstreamBranch) {
        branchNames.add(localBranch.upstreamBranch);
      } else {
        branchNames.add(localBranch.name);
      }
    }
  }

  const aggregated: AggregatedBranch[] = [];

  for (const branchName of branchNames) {
    const remotes = new Set<string>();
    const trackingRepos: WorkspaceRepo[] = [];
    const activeRepos: WorkspaceRepo[] = [];
    const remoteOnlyRepos: WorkspaceRepo[] = [];
    const localOnlyRepos: WorkspaceRepo[] = [];
    const missingRepos: WorkspaceRepo[] = [];

    for (const snap of snapshots) {
      const matchingRemoteBranches = snap.remoteBranches.filter((rb) => rb.name === branchName);
      for (const rb of matchingRemoteBranches) {
        remotes.add(rb.remote);
      }

      const trackingLocal = findTrackingLocalBranch(snap, branchName);
      if (trackingLocal) {
        if (trackingLocal.upstreamRemote) {
          remotes.add(trackingLocal.upstreamRemote);
        }
        if (trackingLocal.upstreamBranch || matchingRemoteBranches.length > 0) {
          trackingRepos.push(snap.repo);
          if (trackingLocal.isCurrent) {
            activeRepos.push(snap.repo);
          }
        } else {
          localOnlyRepos.push(snap.repo);
        }
      } else if (matchingRemoteBranches.length > 0) {
        remoteOnlyRepos.push(snap.repo);
      } else {
        missingRepos.push(snap.repo);
      }
    }

    aggregated.push({
      name: branchName,
      remotes: Array.from(remotes).sort(),
      trackingRepos,
      activeRepos,
      remoteOnlyRepos,
      localOnlyRepos,
      missingRepos,
    });
  }

  aggregated.sort((a, b) => {
    // Primary: more tracking repos first
    if (b.trackingRepos.length !== a.trackingRepos.length) {
      return b.trackingRepos.length - a.trackingRepos.length;
    }
    // Secondary: more total available repos (tracking + remote-only)
    const aTotal = a.trackingRepos.length + a.remoteOnlyRepos.length;
    const bTotal = b.trackingRepos.length + b.remoteOnlyRepos.length;
    if (bTotal !== aTotal) {
      return bTotal - aTotal;
    }
    // Tertiary: more repos currently checked out on this branch
    if (b.activeRepos.length !== a.activeRepos.length) {
      return b.activeRepos.length - a.activeRepos.length;
    }
    return a.name.localeCompare(b.name);
  });

  return aggregated;
}

function findTrackingLocalBranch(
  snapshot: RepoBranchSnapshot,
  branchName: string,
  explicitRemote?: string,
  defaultRemote = 'origin',
): LocalBranchInfo | undefined {
  const upstreamMatches = snapshot.localBranches.filter((local) => {
    if (local.upstreamBranch !== branchName) {
      return false;
    }
    if (explicitRemote) {
      return local.upstreamRemote === explicitRemote;
    }
    return true;
  });

  if (upstreamMatches.length > 0) {
    upstreamMatches.sort((a, b) => {
      const aDefault = a.upstreamRemote === defaultRemote ? 1 : 0;
      const bDefault = b.upstreamRemote === defaultRemote ? 1 : 0;
      if (bDefault !== aDefault) {
        return bDefault - aDefault;
      }
      const aExact = a.name === branchName ? 1 : 0;
      const bExact = b.name === branchName ? 1 : 0;
      if (bExact !== aExact) {
        return bExact - aExact;
      }
      const aCur = a.isCurrent ? 1 : 0;
      const bCur = b.isCurrent ? 1 : 0;
      return bCur - aCur;
    });
    return upstreamMatches[0];
  }

  // Fallback: local branch with the exact same name that has no upstream configured yet
  const exactUnconfigured = snapshot.localBranches.find(
    (local) => local.name === branchName && !local.upstreamRef,
  );
  return exactUnconfigured;
}

export function resolveBranchTarget(
  snapshot: RepoBranchSnapshot,
  branchName: string,
  explicitRemote: string | undefined,
  defaultRemote: string,
): BranchResolution {
  if (snapshot.inspectError) {
    return {
      kind: 'unavailable',
      reason: `Could not inspect repository: ${snapshot.inspectError}`,
    };
  }

  if (snapshot.remotes.length === 0) {
    return {
      kind: 'unavailable',
      reason: 'No remotes configured',
    };
  }

  if (explicitRemote && !snapshot.remotes.includes(explicitRemote)) {
    return {
      kind: 'unavailable',
      reason: `Remote '${explicitRemote}' is not configured`,
    };
  }

  const localBranch = findTrackingLocalBranch(
    snapshot,
    branchName,
    explicitRemote,
    defaultRemote,
  );

  if (localBranch) {
    const remote = resolveRemoteForRepo(
      snapshot,
      branchName,
      explicitRemote ?? localBranch.upstreamRemote,
      defaultRemote,
    );

    if (!remote) {
      return {
        kind: 'unavailable',
        reason: `Could not determine remote for branch '${branchName}'`,
      };
    }

    return {
      kind: 'tracked',
      remote,
      remoteBranch: branchName,
      localBranch,
    };
  }

  // No local tracking branch exists in this repository.
  const candidateRemote = resolveRemoteForRepo(
    snapshot,
    branchName,
    explicitRemote,
    defaultRemote,
  );

  if (!candidateRemote) {
    return {
      kind: 'unavailable',
      reason: `Branch '${branchName}' not found`,
    };
  }

  const knownOnRemote = snapshot.remoteBranches.some(
    (rb) => rb.remote === candidateRemote && rb.name === branchName,
  );

  return {
    kind: 'no-local-tracking',
    remote: candidateRemote,
    remoteBranch: branchName,
    knownOnRemote,
  };
}

function resolveRemoteForRepo(
  snapshot: RepoBranchSnapshot,
  branchName: string,
  preferredRemote: string | undefined,
  defaultRemote: string,
): string | undefined {
  if (preferredRemote && snapshot.remotes.includes(preferredRemote)) {
    return preferredRemote;
  }

  // Check if defaultRemote advertises this branch
  if (
    snapshot.remotes.includes(defaultRemote) &&
    snapshot.remoteBranches.some((rb) => rb.remote === defaultRemote && rb.name === branchName)
  ) {
    return defaultRemote;
  }

  // Check if any other remote advertises this branch
  const matchingRemote = snapshot.remoteBranches.find((rb) => rb.name === branchName);
  if (matchingRemote) {
    return matchingRemote.remote;
  }

  // Fall back to defaultRemote if configured, or the single remote
  if (snapshot.remotes.includes(defaultRemote)) {
    return defaultRemote;
  }

  if (snapshot.remotes.length === 1) {
    return snapshot.remotes[0];
  }

  return snapshot.remotes[0];
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function findWorktreeHoldingBranch(
  runner: GitRunner,
  repoRoot: string,
  localBranchName: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const res = await runner.exec(repoRoot, ['worktree', 'list', '--porcelain'], { signal });
  if (res.exitCode !== 0) {
    return undefined;
  }

  const targetRef = `refs/heads/${localBranchName}`;
  const selfReal = safeRealpath(repoRoot);
  let currentWorktree: string | undefined;

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentWorktree = undefined;
      continue;
    }

    if (line.startsWith('worktree ')) {
      currentWorktree = line.slice('worktree '.length).trim();
    } else if (line.startsWith('branch ') && currentWorktree) {
      const ref = line.slice('branch '.length).trim();
      if (ref === targetRef && safeRealpath(currentWorktree) !== selfReal) {
        return currentWorktree;
      }
    }
  }

  return undefined;
}

function isRemoteRefMissingError(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  return (
    /couldn't find remote ref/i.test(combined) ||
    /no such ref was fetched/i.test(combined) ||
    /remote ref does not exist/i.test(combined)
  );
}

export function summarizeGitError(stderr: string, stdout: string): string {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const priorityLine =
    lines.find((line) => /^(CONFLICT|fatal:|error:)/i.test(line)) ??
    lines.find((line) => /conflict|overwritten|unstaged|uncommitted|rejected|denied|could not/i.test(line)) ??
    lines[0];

  if (!priorityLine) {
    return 'Git command failed with no output';
  }

  return priorityLine.replace(/^(fatal|error):\s*/i, '');
}

async function revParse(
  runner: GitRunner,
  cwd: string,
  ref: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const res = await runner.exec(cwd, ['rev-parse', '--verify', ref], { signal });
  if (res.exitCode !== 0) {
    return undefined;
  }
  return res.stdout.trim() || undefined;
}

async function checkRemoteBranchExists(
  runner: GitRunner,
  cwd: string,
  remote: string,
  remoteBranch: string,
  signal?: AbortSignal,
): Promise<{ exists: boolean; error?: string }> {
  const res = await runner.exec(
    cwd,
    ['ls-remote', '--heads', remote, `refs/heads/${remoteBranch}`],
    { signal },
  );
  if (res.exitCode !== 0) {
    return { exists: false, error: summarizeGitError(res.stderr, res.stdout) };
  }
  return { exists: res.stdout.trim().length > 0 };
}

export async function pullBranchInRepo(
  runner: GitRunner,
  snapshot: RepoBranchSnapshot,
  request: PullTargetRequest,
  options: Pick<
    PullOptions,
    'mode' | 'defaultRemote' | 'createLocalBranchIfMissing' | 'autoStash' | 'signal'
  >,
  batchRepoRealPaths: ReadonlySet<string>,
): Promise<PullRepoResult> {
  const { repo } = snapshot;

  if (options.signal?.aborted) {
    return {
      repo,
      status: 'failed',
      message: 'Cancelled',
    };
  }

  if (request.kind === 'current') {
    return pullCurrentBranchInRepo(runner, snapshot, options);
  }

  const resolution = resolveBranchTarget(
    snapshot,
    request.branchName,
    request.explicitRemote,
    options.defaultRemote,
  );

  if (resolution.kind === 'unavailable') {
    return {
      repo,
      status: 'unavailable',
      message: resolution.reason,
    };
  }

  if (resolution.kind === 'no-local-tracking') {
    const { remote, remoteBranch } = resolution;

    if (!options.createLocalBranchIfMissing) {
      let existsOnRemote = resolution.knownOnRemote;

      if (!existsOnRemote && request.checkRemoteIfUncached) {
        const probe = await checkRemoteBranchExists(
          runner,
          repo.rootPath,
          remote,
          remoteBranch,
          options.signal,
        );
        if (probe.error) {
          return {
            repo,
            status: 'failed',
            remote,
            remoteBranch,
            message: probe.error,
            rawError: probe.error,
          };
        }
        existsOnRemote = probe.exists;
      }

      if (existsOnRemote) {
        return {
          repo,
          status: 'unavailable',
          remote,
          remoteBranch,
          message: `Remote '${remote}/${remoteBranch}' exists, but no local tracking branch`,
          remoteOnly: { remote, remoteBranch },
        };
      }

      return {
        repo,
        status: 'unavailable',
        remote,
        remoteBranch,
        message: `Branch '${remoteBranch}' not found in repository`,
      };
    }

    // createLocalBranchIfMissing === true: fetch and create local tracking branch without switching HEAD
    const fetchRes = await runner.exec(
      repo.rootPath,
      ['fetch', remote, `+refs/heads/${remoteBranch}:refs/remotes/${remote}/${remoteBranch}`],
      { signal: options.signal },
    );

    if (fetchRes.exitCode !== 0) {
      if (isRemoteRefMissingError(fetchRes.stderr, fetchRes.stdout)) {
        return {
          repo,
          status: 'unavailable',
          remote,
          remoteBranch,
          message: `Branch '${remoteBranch}' not found on remote '${remote}'`,
        };
      }
      return {
        repo,
        status: 'failed',
        remote,
        remoteBranch,
        message: summarizeGitError(fetchRes.stderr, fetchRes.stdout),
        rawError: `${fetchRes.stderr}\n${fetchRes.stdout}`.trim(),
      };
    }

    const createRes = await runner.exec(
      repo.rootPath,
      ['branch', '--track', remoteBranch, `refs/remotes/${remote}/${remoteBranch}`],
      { signal: options.signal },
    );

    if (createRes.exitCode !== 0) {
      return {
        repo,
        status: 'failed',
        localBranch: remoteBranch,
        remote,
        remoteBranch,
        message: summarizeGitError(createRes.stderr, createRes.stdout),
        rawError: `${createRes.stderr}\n${createRes.stdout}`.trim(),
      };
    }

    return {
      repo,
      status: 'pulled',
      localBranch: remoteBranch,
      remote,
      remoteBranch,
      message: `Created local branch '${remoteBranch}' tracking '${remote}/${remoteBranch}'`,
    };
  }

  // resolution.kind === 'tracked'
  const { remote, remoteBranch, localBranch } = resolution;

  // Path 1: tracking local branch is currently checked out -> native `git pull [--rebase] <remote> <branch>`
  if (localBranch.isCurrent) {
    const beforeSha = await revParse(runner, repo.rootPath, 'HEAD', options.signal);
    const args = ['pull'];
    if (options.mode === 'rebase') {
      args.push('--rebase');
    }
    if (options.autoStash) {
      args.push('--autostash');
    }
    args.push(remote, remoteBranch);

    const pullRes = await runner.exec(repo.rootPath, args, { signal: options.signal });

    if (pullRes.exitCode !== 0) {
      if (isRemoteRefMissingError(pullRes.stderr, pullRes.stdout)) {
        return {
          repo,
          status: 'unavailable',
          localBranch: localBranch.name,
          remote,
          remoteBranch,
          message: `Branch '${remoteBranch}' not found on remote '${remote}'`,
        };
      }

      return {
        repo,
        status: 'failed',
        localBranch: localBranch.name,
        remote,
        remoteBranch,
        message: summarizeGitError(pullRes.stderr, pullRes.stdout),
        rawError: `${pullRes.stderr}\n${pullRes.stdout}`.trim(),
      };
    }

    const afterSha = await revParse(runner, repo.rootPath, 'HEAD', options.signal);
    if (beforeSha && afterSha && beforeSha === afterSha) {
      return {
        repo,
        status: 'up-to-date',
        localBranch: localBranch.name,
        remote,
        remoteBranch,
        message: `'${localBranch.name}' is already up to date with '${remote}/${remoteBranch}'`,
      };
    }

    const verb = options.mode === 'rebase' ? 'Rebased' : 'Pulled';
    const shaInfo =
      beforeSha && afterSha
        ? ` (${beforeSha.slice(0, 7)}..${afterSha.slice(0, 7)})`
        : '';

    return {
      repo,
      status: 'pulled',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: `${verb} '${remote}/${remoteBranch}' into '${localBranch.name}'${shaInfo}`,
    };
  }

  // Path 2: tracking local branch is NOT currently checked out -> fetch + atomic fast-forward without touching HEAD
  const otherWorktree = await findWorktreeHoldingBranch(
    runner,
    repo.rootPath,
    localBranch.name,
    options.signal,
  );
  if (otherWorktree) {
    if (batchRepoRealPaths.has(safeRealpath(otherWorktree))) {
      return {
        repo,
        status: 'up-to-date',
        localBranch: localBranch.name,
        remote,
        remoteBranch,
        message: `Handled via open worktree '${path.basename(otherWorktree)}'`,
      };
    }
    return {
      repo,
      status: 'failed',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: `Local branch '${localBranch.name}' is checked out in worktree '${otherWorktree}'`,
    };
  }

  const fetchRes = await runner.exec(
    repo.rootPath,
    ['fetch', remote, `+refs/heads/${remoteBranch}:refs/remotes/${remote}/${remoteBranch}`],
    { signal: options.signal },
  );

  if (fetchRes.exitCode !== 0) {
    if (isRemoteRefMissingError(fetchRes.stderr, fetchRes.stdout)) {
      return {
        repo,
        status: 'unavailable',
        localBranch: localBranch.name,
        remote,
        remoteBranch,
        message: `Branch '${remoteBranch}' not found on remote '${remote}'`,
      };
    }

    return {
      repo,
      status: 'failed',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: summarizeGitError(fetchRes.stderr, fetchRes.stdout),
      rawError: `${fetchRes.stderr}\n${fetchRes.stdout}`.trim(),
    };
  }

  const localRef = `refs/heads/${localBranch.name}`;
  const remoteRef = `refs/remotes/${remote}/${remoteBranch}`;
  const [localSha, remoteSha] = await Promise.all([
    revParse(runner, repo.rootPath, localRef, options.signal),
    revParse(runner, repo.rootPath, remoteRef, options.signal),
  ]);

  if (!localSha || !remoteSha) {
    return {
      repo,
      status: 'failed',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: `Could not resolve refs for '${localBranch.name}' and '${remote}/${remoteBranch}'`,
    };
  }

  if (localSha === remoteSha) {
    return {
      repo,
      status: 'up-to-date',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: `'${localBranch.name}' is already up to date with '${remote}/${remoteBranch}'`,
    };
  }

  const countRes = await runner.exec(
    repo.rootPath,
    ['rev-list', '--left-right', '--count', `${localRef}...${remoteRef}`],
    { signal: options.signal },
  );

  if (countRes.exitCode !== 0) {
    return {
      repo,
      status: 'failed',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: summarizeGitError(countRes.stderr, countRes.stdout),
      rawError: `${countRes.stderr}\n${countRes.stdout}`.trim(),
    };
  }

  const [aheadStr = '0', behindStr = '0'] = countRes.stdout.trim().split(/\s+/);
  const ahead = Number.parseInt(aheadStr, 10) || 0;
  const behind = Number.parseInt(behindStr, 10) || 0;

  if (behind === 0) {
    return {
      repo,
      status: 'up-to-date',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: `'${localBranch.name}' is ahead of '${remote}/${remoteBranch}' by ${ahead} commit${ahead === 1 ? '' : 's'} (nothing to pull)`,
    };
  }

  if (ahead === 0 && behind > 0) {
    const updateRes = await runner.exec(
      repo.rootPath,
      [
        'update-ref',
        '-m',
        `pull (${remote}/${remoteBranch}): Fast-forward`,
        localRef,
        remoteSha,
        localSha,
      ],
      { signal: options.signal },
    );

    if (updateRes.exitCode !== 0) {
      return {
        repo,
        status: 'failed',
        localBranch: localBranch.name,
        remote,
        remoteBranch,
        message: summarizeGitError(updateRes.stderr, updateRes.stdout),
        rawError: `${updateRes.stderr}\n${updateRes.stdout}`.trim(),
      };
    }

    const headDesc = snapshot.currentBranch ?? 'detached HEAD';
    return {
      repo,
      status: 'pulled',
      localBranch: localBranch.name,
      remote,
      remoteBranch,
      message: `Fast-forwarded '${localBranch.name}' by ${behind} commit${behind === 1 ? '' : 's'} (${localSha.slice(0, 7)}..${remoteSha.slice(0, 7)}, HEAD stays on '${headDesc}')`,
    };
  }

  // ahead > 0 && behind > 0 while on a different branch
  const actionVerb = options.mode === 'rebase' ? 'rebase' : 'merge';
  const headDesc = snapshot.currentBranch ?? 'detached HEAD';
  return {
    repo,
    status: 'failed',
    localBranch: localBranch.name,
    remote,
    remoteBranch,
    message: `Local branch '${localBranch.name}' diverged (+${ahead}/-${behind} vs '${remote}/${remoteBranch}') while '${headDesc}' is checked out — checkout '${localBranch.name}' to ${actionVerb}`,
  };
}

async function pullCurrentBranchInRepo(
  runner: GitRunner,
  snapshot: RepoBranchSnapshot,
  options: Pick<PullOptions, 'mode' | 'autoStash' | 'signal'>,
): Promise<PullRepoResult> {
  const { repo } = snapshot;

  if (snapshot.inspectError) {
    return {
      repo,
      status: 'unavailable',
      message: `Could not inspect repository: ${snapshot.inspectError}`,
    };
  }

  if (snapshot.remotes.length === 0) {
    return {
      repo,
      status: 'unavailable',
      message: 'No remotes configured',
    };
  }

  const currentLocal = snapshot.localBranches.find((b) => b.isCurrent);
  if (!currentLocal) {
    return {
      repo,
      status: 'unavailable',
      message: 'Repository is in detached HEAD state (or has no commits)',
    };
  }

  if (!currentLocal.upstreamRemote || !currentLocal.upstreamBranch) {
    return {
      repo,
      status: 'unavailable',
      localBranch: currentLocal.name,
      message: `Current branch '${currentLocal.name}' has no upstream tracking branch configured`,
    };
  }

  const beforeSha = await revParse(runner, repo.rootPath, 'HEAD', options.signal);
  const args = ['pull'];
  if (options.mode === 'rebase') {
    args.push('--rebase');
  }
  if (options.autoStash) {
    args.push('--autostash');
  }

  const pullRes = await runner.exec(repo.rootPath, args, { signal: options.signal });

  if (pullRes.exitCode !== 0) {
    if (isRemoteRefMissingError(pullRes.stderr, pullRes.stdout)) {
      return {
        repo,
        status: 'unavailable',
        localBranch: currentLocal.name,
        remote: currentLocal.upstreamRemote,
        remoteBranch: currentLocal.upstreamBranch,
        message: `Upstream branch '${currentLocal.upstreamRemote}/${currentLocal.upstreamBranch}' no longer exists on remote`,
      };
    }

    return {
      repo,
      status: 'failed',
      localBranch: currentLocal.name,
      remote: currentLocal.upstreamRemote,
      remoteBranch: currentLocal.upstreamBranch,
      message: summarizeGitError(pullRes.stderr, pullRes.stdout),
      rawError: `${pullRes.stderr}\n${pullRes.stdout}`.trim(),
    };
  }

  const afterSha = await revParse(runner, repo.rootPath, 'HEAD', options.signal);
  if (beforeSha && afterSha && beforeSha === afterSha) {
    return {
      repo,
      status: 'up-to-date',
      localBranch: currentLocal.name,
      remote: currentLocal.upstreamRemote,
      remoteBranch: currentLocal.upstreamBranch,
      message: `'${currentLocal.name}' is already up to date`,
    };
  }

  const verb = options.mode === 'rebase' ? 'Rebased' : 'Pulled';
  const shaInfo =
    beforeSha && afterSha ? ` (${beforeSha.slice(0, 7)}..${afterSha.slice(0, 7)})` : '';

  return {
    repo,
    status: 'pulled',
    localBranch: currentLocal.name,
    remote: currentLocal.upstreamRemote,
    remoteBranch: currentLocal.upstreamBranch,
    message: `${verb} '${currentLocal.name}' from '${currentLocal.upstreamRemote}/${currentLocal.upstreamBranch}'${shaInfo}`,
  };
}

export async function pullAllRepos(
  runner: GitRunner,
  snapshots: readonly RepoBranchSnapshot[],
  request: PullTargetRequest,
  options: PullOptions,
): Promise<PullAllSummary> {
  const batchRepoRealPaths = new Set(snapshots.map((s) => safeRealpath(s.repo.rootPath)));
  let completed = 0;

  const results = await runWithConcurrency(
    snapshots,
    options.concurrency,
    async (snapshot) => {
      const result = await pullBranchInRepo(
        runner,
        snapshot,
        request,
        options,
        batchRepoRealPaths,
      );

      // Refresh VS Code SCM state when refs/working tree may have changed
      if (result.status === 'pulled' || result.status === 'failed') {
        try {
          await snapshot.repo.refresh();
        } catch {
          // Ignore UI refresh errors
        }
      }

      completed += 1;
      options.onRepoComplete?.(result, completed, snapshots.length);
      return result;
    },
  );

  const targetLabel =
    request.kind === 'current'
      ? 'current branch'
      : request.explicitRemote
        ? `${request.explicitRemote}/${request.branchName}`
        : request.branchName;

  return {
    mode: options.mode,
    targetLabel,
    results,
    pulled: results.filter((r) => r.status === 'pulled'),
    upToDate: results.filter((r) => r.status === 'up-to-date'),
    unavailable: results.filter((r) => r.status === 'unavailable'),
    failed: results.filter((r) => r.status === 'failed'),
    remoteOnly: results.filter((r) => r.remoteOnly !== undefined),
    cancelled: Boolean(options.signal?.aborted),
  };
}

export async function createTrackingBranchesForRepos(
  runner: GitRunner,
  targets: readonly { repo: WorkspaceRepo; remote: string; remoteBranch: string }[],
  concurrency = 4,
  signal?: AbortSignal,
): Promise<PullRepoResult[]> {
  return runWithConcurrency(targets, concurrency, async ({ repo, remote, remoteBranch }) => {
    const fetchRes = await runner.exec(
      repo.rootPath,
      ['fetch', remote, `+refs/heads/${remoteBranch}:refs/remotes/${remote}/${remoteBranch}`],
      { signal },
    );

    if (fetchRes.exitCode !== 0) {
      return {
        repo,
        status: 'failed' as const,
        remote,
        remoteBranch,
        message: summarizeGitError(fetchRes.stderr, fetchRes.stdout),
        rawError: `${fetchRes.stderr}\n${fetchRes.stdout}`.trim(),
      };
    }

    const createRes = await runner.exec(
      repo.rootPath,
      ['branch', '--track', remoteBranch, `refs/remotes/${remote}/${remoteBranch}`],
      { signal },
    );

    if (createRes.exitCode !== 0) {
      return {
        repo,
        status: 'failed' as const,
        localBranch: remoteBranch,
        remote,
        remoteBranch,
        message: summarizeGitError(createRes.stderr, createRes.stdout),
        rawError: `${createRes.stderr}\n${createRes.stdout}`.trim(),
      };
    }

    try {
      await repo.refresh();
    } catch {
      // Ignore UI refresh errors
    }

    return {
      repo,
      status: 'pulled' as const,
      localBranch: remoteBranch,
      remote,
      remoteBranch,
      message: `Created local branch '${remoteBranch}' tracking '${remote}/${remoteBranch}'`,
    };
  });
}
