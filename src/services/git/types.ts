export type PullMode = 'pull' | 'rebase';

export interface WorkspaceRepo {
  /** Short unique display name for UI/notifications (disambiguated if basenames collide). */
  readonly name: string;
  /** Absolute filesystem path to the repository root. */
  readonly rootPath: string;
  /** Refresh VS Code SCM state after modifying refs/working tree. */
  refresh(): Promise<void>;
}

export interface LocalBranchInfo {
  readonly name: string;
  readonly isCurrent: boolean;
  /** Full upstream ref (e.g. "refs/remotes/origin/main"), if configured. */
  readonly upstreamRef?: string;
  /** Remote name parsed from upstreamRef (e.g. "origin"). */
  readonly upstreamRemote?: string;
  /** Branch name on the remote parsed from upstreamRef (e.g. "main"). */
  readonly upstreamBranch?: string;
}

export interface RemoteBranchInfo {
  readonly remote: string;
  readonly name: string;
  readonly fullName: string;
}

export interface RepoBranchSnapshot {
  readonly repo: WorkspaceRepo;
  readonly remotes: readonly string[];
  readonly currentBranch?: string;
  readonly localBranches: readonly LocalBranchInfo[];
  readonly remoteBranches: readonly RemoteBranchInfo[];
  /** Non-fatal error encountered while inspecting this repository. */
  readonly inspectError?: string;
}

export interface AggregatedBranch {
  /** Normalized branch name (without remote prefix, e.g. "main" or "feature/auth"). */
  readonly name: string;
  /** Remotes across the workspace that advertise this branch. */
  readonly remotes: readonly string[];
  /** Repos that have a local branch tracking <remote>/<name> (or local <name> with remote available). */
  readonly trackingRepos: readonly WorkspaceRepo[];
  /** Subset of trackingRepos where the tracking local branch is currently checked out. */
  readonly activeRepos: readonly WorkspaceRepo[];
  /** Repos where <remote>/<name> exists on a remote, but no local tracking branch exists yet. */
  readonly remoteOnlyRepos: readonly WorkspaceRepo[];
  /** Repos where local <name> exists without any cached remote ref. */
  readonly localOnlyRepos: readonly WorkspaceRepo[];
  /** Repos that do not have this branch locally or in cached remote refs. */
  readonly missingRepos: readonly WorkspaceRepo[];
}

export type PullTargetRequest =
  | { readonly kind: 'current' }
  | {
      readonly kind: 'branch';
      readonly branchName: string;
      readonly explicitRemote?: string;
      /** When true, checks `git ls-remote` if a repo has no local or cached remote ref. */
      readonly checkRemoteIfUncached?: boolean;
    };

export interface PullOptions {
  readonly mode: PullMode;
  readonly defaultRemote: string;
  readonly createLocalBranchIfMissing: boolean;
  readonly autoStash: boolean;
  readonly concurrency: number;
  readonly signal?: AbortSignal;
  readonly onRepoComplete?: (
    result: PullRepoResult,
    completed: number,
    total: number,
  ) => void;
}

export type PullRepoStatus = 'pulled' | 'up-to-date' | 'unavailable' | 'failed';

export interface PullRepoResult {
  readonly repo: WorkspaceRepo;
  readonly status: PullRepoStatus;
  readonly localBranch?: string;
  readonly remote?: string;
  readonly remoteBranch?: string;
  /** Human-readable summary of what happened or why it could not be pulled. */
  readonly message: string;
  /** Raw stderr/stdout from Git when status === 'failed'. */
  readonly rawError?: string;
  /** Set when status === 'unavailable' solely because no local tracking branch exists yet. */
  readonly remoteOnly?: {
    readonly remote: string;
    readonly remoteBranch: string;
  };
}

export interface PullAllSummary {
  readonly mode: PullMode;
  readonly targetLabel: string;
  readonly results: readonly PullRepoResult[];
  readonly pulled: readonly PullRepoResult[];
  readonly upToDate: readonly PullRepoResult[];
  readonly unavailable: readonly PullRepoResult[];
  readonly failed: readonly PullRepoResult[];
  readonly remoteOnly: readonly PullRepoResult[];
  readonly cancelled: boolean;
}
