import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Logger } from '../../core/logger';
import {
  aggregateBranchesAcrossRepos,
  createTrackingBranchesForRepos,
  disambiguateRepoNames,
  fetchAllRepos,
  inspectAllRepos,
  parseBranchQuery,
  pullAllRepos,
} from './gitOperations';
import { NodeGitRunner, type GitRunner } from './gitRunner';
import type {
  AggregatedBranch,
  PullAllSummary,
  PullOptions,
  PullRepoResult,
  PullTargetRequest,
  RepoBranchSnapshot,
  WorkspaceRepo,
} from './types';

interface VscodeGitRepository {
  readonly rootUri: vscode.Uri;
  status(): Promise<void>;
}

interface VscodeGitApi {
  readonly state: 'uninitialized' | 'initialized';
  readonly onDidChangeState: vscode.Event<'uninitialized' | 'initialized'>;
  readonly onDidOpenRepository: vscode.Event<VscodeGitRepository>;
  readonly git: { readonly path: string };
  readonly repositories: VscodeGitRepository[];
}

interface VscodeGitExtension {
  readonly enabled: boolean;
  getAPI(version: 1): VscodeGitApi;
}

export interface GitCommandSettings {
  readonly concurrency: number;
  readonly defaultRemote: string;
  readonly createLocalBranchIfMissing: boolean;
  readonly autoStash: boolean;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function waitForGitApiReady(api: VscodeGitApi, timeoutMs = 2500): Promise<void> {
  if (api.state === 'initialized' || api.repositories.length > 0) {
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stateSub.dispose();
      openSub.dispose();
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);
    const stateSub = api.onDidChangeState((state) => {
      if (state === 'initialized') {
        finish();
      }
    });
    const openSub = api.onDidOpenRepository(() => {
      // Allow a brief tick for sibling repos in a multi-root workspace to register
      setTimeout(finish, 150);
    });
  });
}

async function discoverFallbackRepos(
  runner: GitRunner,
  logger: Logger,
): Promise<string[]> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return [];
  }

  const found: string[] = [];

  for (const folder of folders) {
    if (folder.uri.scheme !== 'file') {
      continue;
    }

    const folderPath = folder.uri.fsPath;
    const topLevelRes = await runner.exec(folderPath, ['rev-parse', '--show-toplevel']);
    if (topLevelRes.exitCode === 0 && topLevelRes.stdout.trim()) {
      found.push(topLevelRes.stdout.trim());
      continue;
    }

    // If workspace folder is a parent directory containing multiple git repos, scan 1 level deep
    try {
      const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
          continue;
        }
        const candidate = path.join(folderPath, entry.name);
        try {
          await fs.promises.access(path.join(candidate, '.git'));
          found.push(candidate);
        } catch {
          // Not a git repo
        }
      }
    } catch (error) {
      logger.debug(`[git] Fallback scan skipped "${folderPath}": ${String(error)}`);
    }
  }

  return found;
}

export class GitService {
  constructor(private readonly logger: Logger) {}

  getSettings(): GitCommandSettings {
    const config = vscode.workspace.getConfiguration('sf5Commands.git');
    const rawConcurrency = config.get<number>('concurrency', 4);
    const concurrency = Math.max(1, Math.min(16, Math.floor(rawConcurrency) || 4));
    const defaultRemote = (config.get<string>('defaultRemote', 'origin') || 'origin').trim();
    const createLocalBranchIfMissing = config.get<boolean>(
      'createLocalBranchIfMissing',
      false,
    );
    const autoStash = config.get<boolean>('autoStash', false);

    return {
      concurrency,
      defaultRemote: defaultRemote || 'origin',
      createLocalBranchIfMissing,
      autoStash,
    };
  }

  async discoverRepositories(): Promise<{ repos: WorkspaceRepo[]; runner: GitRunner }> {
    let gitExecutable = 'git';
    const rawEntries: Array<{ rootPath: string; refresh: () => Promise<void> }> = [];

    const gitExtension = vscode.extensions.getExtension<VscodeGitExtension>('vscode.git');
    if (gitExtension) {
      try {
        if (!gitExtension.isActive) {
          await gitExtension.activate();
        }
        if (gitExtension.exports?.enabled) {
          const api = gitExtension.exports.getAPI(1);
          if (api.git?.path) {
            gitExecutable = api.git.path;
          }
          await waitForGitApiReady(api);

          for (const repo of api.repositories) {
            if (repo.rootUri.scheme !== 'file') {
              continue;
            }
            rawEntries.push({
              rootPath: repo.rootUri.fsPath,
              refresh: async () => {
                await repo.status();
              },
            });
          }
        }
      } catch (error) {
        this.logger.warn(`[git] Could not query vscode.git API, using fallback: ${String(error)}`);
      }
    }

    const runner = new NodeGitRunner(gitExecutable);

    if (rawEntries.length === 0) {
      const fallbackPaths = await discoverFallbackRepos(runner, this.logger);
      for (const rootPath of fallbackPaths) {
        rawEntries.push({
          rootPath,
          refresh: async () => undefined,
        });
      }
    }

    // Deduplicate by resolved realpath
    const uniqueByRealPath = new Map<string, { rootPath: string; refresh: () => Promise<void> }>();
    for (const entry of rawEntries) {
      const key = safeRealpath(entry.rootPath);
      if (!uniqueByRealPath.has(key)) {
        uniqueByRealPath.set(key, entry);
      }
    }

    const uniqueEntries = Array.from(uniqueByRealPath.values());
    const names = disambiguateRepoNames(uniqueEntries.map((e) => e.rootPath));

    const repos: WorkspaceRepo[] = uniqueEntries
      .map((entry) => ({
        name: names.get(path.resolve(entry.rootPath)) ?? path.basename(entry.rootPath),
        rootPath: entry.rootPath,
        refresh: entry.refresh,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return { repos, runner };
  }

  inspectAll(
    runner: GitRunner,
    repos: readonly WorkspaceRepo[],
    concurrency?: number,
    signal?: AbortSignal,
  ): Promise<RepoBranchSnapshot[]> {
    return inspectAllRepos(runner, repos, concurrency, signal);
  }

  fetchAll(
    runner: GitRunner,
    repos: readonly WorkspaceRepo[],
    concurrency?: number,
    signal?: AbortSignal,
  ): Promise<Array<{ repo: WorkspaceRepo; ok: boolean; error?: string }>> {
    return fetchAllRepos(runner, repos, concurrency, signal);
  }

  aggregateBranches(snapshots: readonly RepoBranchSnapshot[]): AggregatedBranch[] {
    return aggregateBranchesAcrossRepos(snapshots);
  }

  parseQuery(rawInput: string, knownRemotes: ReadonlySet<string>) {
    return parseBranchQuery(rawInput, knownRemotes);
  }

  pullAll(
    runner: GitRunner,
    snapshots: readonly RepoBranchSnapshot[],
    request: PullTargetRequest,
    options: PullOptions,
  ): Promise<PullAllSummary> {
    return pullAllRepos(runner, snapshots, request, options);
  }

  createTrackingBranches(
    runner: GitRunner,
    targets: readonly { repo: WorkspaceRepo; remote: string; remoteBranch: string }[],
    concurrency?: number,
    signal?: AbortSignal,
  ): Promise<PullRepoResult[]> {
    return createTrackingBranchesForRepos(runner, targets, concurrency, signal);
  }
}
