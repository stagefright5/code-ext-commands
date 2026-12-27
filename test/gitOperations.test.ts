import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  aggregateBranchesAcrossRepos,
  createTrackingBranchesForRepos,
  disambiguateRepoNames,
  inspectAllRepos,
  parseBranchQuery,
  pullAllRepos,
} from '../src/services/git/gitOperations';
import { NodeGitRunner } from '../src/services/git/gitRunner';
import type { WorkspaceRepo } from '../src/services/git/types';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function writeAndCommit(cwd: string, file: string, content: string, message: string): string {
  fs.writeFileSync(path.join(cwd, file), content, 'utf8');
  git(cwd, ['add', file]);
  git(cwd, ['commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

function makeWorkspaceRepo(name: string, rootPath: string): WorkspaceRepo {
  return {
    name,
    rootPath,
    refresh: async () => undefined,
  };
}

describe('Pure Git helpers', () => {
  it('disambiguates colliding repository basenames using parent folders', () => {
    const map = disambiguateRepoNames([
      '/work/packages/web',
      '/work/legacy/web',
      '/work/services/api',
    ]);
    expect(map.get(path.resolve('/work/services/api'))).toBe('api');
    expect(map.get(path.resolve('/work/packages/web'))).toBe('packages/web');
    expect(map.get(path.resolve('/work/legacy/web'))).toBe('legacy/web');
  });

  it('normalizes branch queries with or without remote prefixes', () => {
    const remotes = new Set(['origin', 'upstream']);
    expect(parseBranchQuery('main', remotes)).toEqual({ branchName: 'main' });
    expect(parseBranchQuery('feature/auth/v2', remotes)).toEqual({
      branchName: 'feature/auth/v2',
    });
    expect(parseBranchQuery('origin/main', remotes)).toEqual({
      explicitRemote: 'origin',
      branchName: 'main',
    });
    expect(parseBranchQuery('origin/feature/auth', remotes)).toEqual({
      explicitRemote: 'origin',
      branchName: 'feature/auth',
    });
    expect(parseBranchQuery('refs/remotes/upstream/release/1', remotes)).toEqual({
      explicitRemote: 'upstream',
      branchName: 'release/1',
    });
    expect(parseBranchQuery('refs/heads/develop', remotes)).toEqual({
      branchName: 'develop',
    });
  });
});

describe('Real multi-repo Git operations', () => {
  let tmpDir: string;
  const runner = new NodeGitRunner();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf5-git-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Helper: creates a bare remote + a main clone + an optional "teammate" clone to push remote updates.
   */
  function createRepoPair(name: string, initialBranch = 'main') {
    const barePath = path.join(tmpDir, `${name}.bare.git`);
    const localPath = path.join(tmpDir, name);
    const peerPath = path.join(tmpDir, `${name}-peer`);

    fs.mkdirSync(barePath, { recursive: true });
    git(barePath, ['init', '--bare', '-b', initialBranch]);

    git(tmpDir, ['clone', barePath, localPath]);
    git(localPath, ['checkout', '-b', initialBranch]);
    writeAndCommit(localPath, 'README.md', `# ${name}\n`, 'initial commit');
    git(localPath, ['push', '-u', 'origin', initialBranch]);

    git(tmpDir, ['clone', barePath, peerPath]);

    return {
      barePath,
      localPath,
      peerPath,
      repo: makeWorkspaceRepo(name, localPath),
    };
  }

  it('aggregates branches across repos and pulls origin/<branch> into tracking local branches even when not checked out', async () => {
    const repoA = createRepoPair('api');
    const repoB = createRepoPair('web');
    const repoC = createRepoPair('worker');
    const repoD = createRepoPair('docs');
    const repoE = createRepoPair('cli');

    // Create `feature/shared` on api, web, worker, cli (NOT docs)
    for (const r of [repoA, repoB, repoC, repoE]) {
      git(r.peerPath, ['checkout', '-b', 'feature/shared']);
      writeAndCommit(r.peerPath, 'shared.txt', 'v1\n', 'add shared v1');
      git(r.peerPath, ['push', '-u', 'origin', 'feature/shared']);
      git(r.localPath, ['fetch', 'origin']);
    }

    // api: checked out on `feature/shared` tracking `origin/feature/shared`
    git(repoA.localPath, ['checkout', '--track', 'origin/feature/shared']);

    // web: has local `feature/shared` tracking `origin/feature/shared`, BUT checked out on `main`!
    git(repoB.localPath, ['branch', '--track', 'feature/shared', 'origin/feature/shared']);
    expect(git(repoB.localPath, ['branch', '--show-current'])).toBe('main');

    // worker: remote-only (`origin/feature/shared` exists, NO local tracking branch)
    // docs: does NOT have `feature/shared` at all
    // cli: checked out on `feature/shared` and stays already up to date
    git(repoE.localPath, ['checkout', '--track', 'origin/feature/shared']);

    // Peer pushes v2 commit to `feature/shared` on api, web, worker (NOT cli)
    const apiRemoteSha = writeAndCommit(repoA.peerPath, 'shared.txt', 'v2\n', 'api v2');
    git(repoA.peerPath, ['push', 'origin', 'feature/shared']);

    const webRemoteSha = writeAndCommit(repoB.peerPath, 'shared.txt', 'v2\n', 'web v2');
    git(repoB.peerPath, ['push', 'origin', 'feature/shared']);

    writeAndCommit(repoC.peerPath, 'shared.txt', 'v2\n', 'worker v2');
    git(repoC.peerPath, ['push', 'origin', 'feature/shared']);

    const repos = [repoA.repo, repoB.repo, repoC.repo, repoD.repo, repoE.repo];
    const snapshots = await inspectAllRepos(runner, repos);
    const aggregated = aggregateBranchesAcrossRepos(snapshots);

    const sharedAgg = aggregated.find((b) => b.name === 'feature/shared');
    expect(sharedAgg).toBeDefined();
    expect(sharedAgg!.trackingRepos.map((r) => r.name).sort()).toEqual(['api', 'cli', 'web']);
    expect(sharedAgg!.activeRepos.map((r) => r.name).sort()).toEqual(['api', 'cli']);
    expect(sharedAgg!.remoteOnlyRepos.map((r) => r.name)).toEqual(['worker']);
    expect(sharedAgg!.missingRepos.map((r) => r.name)).toEqual(['docs']);

    // Execute Pull All Repos for `feature/shared`
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'feature/shared' },
      {
        mode: 'pull',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 4,
      },
    );

    const byName = new Map(summary.results.map((r) => [r.repo.name, r]));

    // api: pulled into checked-out `feature/shared`
    expect(byName.get('api')?.status).toBe('pulled');
    expect(git(repoA.localPath, ['rev-parse', 'HEAD'])).toBe(apiRemoteSha);

    // web: fast-forwarded local `feature/shared` while HEAD stayed on `main`!
    expect(byName.get('web')?.status).toBe('pulled');
    expect(git(repoB.localPath, ['branch', '--show-current'])).toBe('main');
    expect(git(repoB.localPath, ['rev-parse', 'refs/heads/feature/shared'])).toBe(webRemoteSha);

    // cli: already up to date
    expect(byName.get('cli')?.status).toBe('up-to-date');

    // worker: unavailable (remote-only, no local tracking branch)
    expect(byName.get('worker')?.status).toBe('unavailable');
    expect(byName.get('worker')?.remoteOnly).toEqual({
      remote: 'origin',
      remoteBranch: 'feature/shared',
    });

    // docs: unavailable (branch not found)
    expect(byName.get('docs')?.status).toBe('unavailable');
    expect(byName.get('docs')?.remoteOnly).toBeUndefined();

    expect(summary.failed).toHaveLength(0);
    expect(summary.remoteOnly).toHaveLength(1);

    // One-click follow-up: create tracking branch on remote-only repo (`worker`) without changing HEAD
    const created = await createTrackingBranchesForRepos(runner, [
      { repo: repoC.repo, remote: 'origin', remoteBranch: 'feature/shared' },
    ]);
    expect(created[0]?.status).toBe('pulled');
    expect(git(repoC.localPath, ['branch', '--show-current'])).toBe('main');
    expect(git(repoC.localPath, ['rev-parse', 'refs/heads/feature/shared'])).toBe(
      git(repoC.peerPath, ['rev-parse', 'HEAD']),
    );
  });

  it('rebases local commits cleanly in Pull (Rebase) mode on checked-out branch', async () => {
    const repo = createRepoPair('service');

    // Peer pushes a commit to origin/main on file remote.txt
    const remoteSha = writeAndCommit(repo.peerPath, 'remote.txt', 'from remote\n', 'remote commit');
    git(repo.peerPath, ['push', 'origin', 'main']);

    // Local makes an independent commit on local.txt
    writeAndCommit(repo.localPath, 'local.txt', 'from local\n', 'local commit');

    const snapshots = await inspectAllRepos(runner, [repo.repo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'main' },
      {
        mode: 'rebase',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 2,
      },
    );

    expect(summary.pulled).toHaveLength(1);
    // Parent of rebased HEAD must be remoteSha (linear history, no merge commit)
    expect(git(repo.localPath, ['rev-parse', 'HEAD~1'])).toBe(remoteSha);
    expect(git(repo.localPath, ['log', '-1', '--pretty=%s'])).toBe('local commit');
  });

  it('pulls origin/<branch> into a differently named local tracking branch', async () => {
    const repo = createRepoPair('custom-track');

    // Peer creates origin/develop
    git(repo.peerPath, ['checkout', '-b', 'develop']);
    writeAndCommit(repo.peerPath, 'dev.txt', 'v1\n', 'dev v1');
    git(repo.peerPath, ['push', '-u', 'origin', 'develop']);

    git(repo.localPath, ['fetch', 'origin']);
    // Local branch `my-dev` tracks `origin/develop`
    git(repo.localPath, ['branch', '--track', 'my-dev', 'origin/develop']);

    const remoteV2 = writeAndCommit(repo.peerPath, 'dev.txt', 'v2\n', 'dev v2');
    git(repo.peerPath, ['push', 'origin', 'develop']);

    const snapshots = await inspectAllRepos(runner, [repo.repo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'develop' },
      {
        mode: 'pull',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 2,
      },
    );

    expect(summary.pulled).toHaveLength(1);
    expect(summary.pulled[0]?.localBranch).toBe('my-dev');
    expect(git(repo.localPath, ['rev-parse', 'refs/heads/my-dev'])).toBe(remoteV2);
    expect(git(repo.localPath, ['branch', '--show-current'])).toBe('main');
  });

  it('reports diverged non-checked-out local branch clearly without switching HEAD', async () => {
    const repo = createRepoPair('diverged');

    git(repo.peerPath, ['checkout', '-b', 'develop']);
    writeAndCommit(repo.peerPath, 'dev.txt', 'v1\n', 'dev v1');
    git(repo.peerPath, ['push', '-u', 'origin', 'develop']);

    git(repo.localPath, ['fetch', 'origin']);
    git(repo.localPath, ['checkout', '--track', 'origin/develop']);
    writeAndCommit(repo.localPath, 'local-only.txt', 'local\n', 'local commit on develop');
    // Switch back to main so `develop` is NOT checked out
    git(repo.localPath, ['checkout', 'main']);

    // Peer pushes a conflicting/divergent commit to origin/develop
    writeAndCommit(repo.peerPath, 'remote-only.txt', 'remote\n', 'remote commit on develop');
    git(repo.peerPath, ['push', 'origin', 'develop']);

    const snapshots = await inspectAllRepos(runner, [repo.repo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'develop' },
      {
        mode: 'rebase',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 2,
      },
    );

    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0]?.message).toMatch(/diverged/i);
    // Must not have switched HEAD!
    expect(git(repo.localPath, ['branch', '--show-current'])).toBe('main');
  });

  it('handles rebase conflict in one repo while succeeding in another repo', async () => {
    const goodRepo = createRepoPair('good');
    const badRepo = createRepoPair('conflict');

    const goodRemoteSha = writeAndCommit(goodRepo.peerPath, 'ok.txt', 'ok\n', 'good update');
    git(goodRepo.peerPath, ['push', 'origin', 'main']);

    // Create true content conflict on README.md in badRepo
    writeAndCommit(badRepo.peerPath, 'README.md', 'remote version\n', 'remote edit');
    git(badRepo.peerPath, ['push', 'origin', 'main']);
    writeAndCommit(badRepo.localPath, 'README.md', 'local conflicting version\n', 'local edit');

    const snapshots = await inspectAllRepos(runner, [goodRepo.repo, badRepo.repo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'main' },
      {
        mode: 'rebase',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 2,
      },
    );

    const byName = new Map(summary.results.map((r) => [r.repo.name, r]));
    expect(byName.get('good')?.status).toBe('pulled');
    expect(git(goodRepo.localPath, ['rev-parse', 'HEAD'])).toBe(goodRemoteSha);
    expect(byName.get('conflict')?.status).toBe('failed');
    expect(byName.get('conflict')?.message).toMatch(/conflict/i);
  });

  it('supports pulling each repo current branch and skips detached HEAD gracefully', async () => {
    const normalRepo = createRepoPair('normal');
    const detachedRepo = createRepoPair('detached');

    const remoteSha = writeAndCommit(normalRepo.peerPath, 'next.txt', 'next\n', 'next');
    git(normalRepo.peerPath, ['push', 'origin', 'main']);

    git(detachedRepo.localPath, ['checkout', '--detach', 'HEAD']);

    const snapshots = await inspectAllRepos(runner, [normalRepo.repo, detachedRepo.repo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'current' },
      {
        mode: 'pull',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 2,
      },
    );

    const byName = new Map(summary.results.map((r) => [r.repo.name, r]));
    expect(byName.get('normal')?.status).toBe('pulled');
    expect(git(normalRepo.localPath, ['rev-parse', 'HEAD'])).toBe(remoteSha);
    expect(byName.get('detached')?.status).toBe('unavailable');
    expect(byName.get('detached')?.message).toMatch(/detached HEAD/i);
  });

  it('delegates cleanly when branch is checked out in an open linked worktree', async () => {
    const mainPair = createRepoPair('monorepo');
    git(mainPair.peerPath, ['checkout', '-b', 'release']);
    writeAndCommit(mainPair.peerPath, 'rel.txt', 'v1\n', 'rel v1');
    git(mainPair.peerPath, ['push', '-u', 'origin', 'release']);

    git(mainPair.localPath, ['fetch', 'origin']);
    const wtPath = path.join(tmpDir, 'monorepo-release-wt');
    git(mainPair.localPath, ['worktree', 'add', '--track', '-b', 'release', wtPath, 'origin/release']);

    const remoteV2 = writeAndCommit(mainPair.peerPath, 'rel.txt', 'v2\n', 'rel v2');
    git(mainPair.peerPath, ['push', 'origin', 'release']);

    const wtRepo = makeWorkspaceRepo('monorepo-release-wt', wtPath);
    const snapshots = await inspectAllRepos(runner, [mainPair.repo, wtRepo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'release' },
      {
        mode: 'pull',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 2,
      },
    );

    const byName = new Map(summary.results.map((r) => [r.repo.name, r]));
    expect(byName.get('monorepo-release-wt')?.status).toBe('pulled');
    expect(byName.get('monorepo')?.status).toBe('up-to-date');
    expect(byName.get('monorepo')?.message).toMatch(/worktree/i);
    expect(git(wtPath, ['rev-parse', 'HEAD'])).toBe(remoteV2);
    expect(summary.failed).toHaveLength(0);
  });

  it('auto-creates local tracking branches without switching HEAD when createLocalBranchIfMissing is enabled', async () => {
    const hasBranch = createRepoPair('has-release');
    const missingBranch = createRepoPair('no-release');

    // Peer pushes brand new branch `release/2.0` WITHOUT local repo fetching first
    git(hasBranch.peerPath, ['checkout', '-b', 'release/2.0']);
    const releaseSha = writeAndCommit(hasBranch.peerPath, 'ver.txt', '2.0\n', 'release 2.0');
    git(hasBranch.peerPath, ['push', '-u', 'origin', 'release/2.0']);

    const snapshots = await inspectAllRepos(runner, [hasBranch.repo, missingBranch.repo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'release/2.0', checkRemoteIfUncached: true },
      {
        mode: 'pull',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: true,
        autoStash: false,
        concurrency: 2,
      },
    );

    const byName = new Map(summary.results.map((r) => [r.repo.name, r]));
    expect(byName.get('has-release')?.status).toBe('pulled');
    expect(git(hasBranch.localPath, ['branch', '--show-current'])).toBe('main');
    expect(git(hasBranch.localPath, ['rev-parse', 'refs/heads/release/2.0'])).toBe(releaseSha);
    expect(byName.get('no-release')?.status).toBe('unavailable');
    expect(byName.get('no-release')?.message).toMatch(/not found/i);
  });

  it('detects remote-only unfetched branch via ls-remote when user types a custom branch name', async () => {
    const hasBranch = createRepoPair('unfetched-remote');
    const missingBranch = createRepoPair('other-repo');

    git(hasBranch.peerPath, ['checkout', '-b', 'hotfix/urgent']);
    writeAndCommit(hasBranch.peerPath, 'fix.txt', 'fix\n', 'hotfix');
    git(hasBranch.peerPath, ['push', '-u', 'origin', 'hotfix/urgent']);

    const snapshots = await inspectAllRepos(runner, [hasBranch.repo, missingBranch.repo]);
    const summary = await pullAllRepos(
      runner,
      snapshots,
      { kind: 'branch', branchName: 'hotfix/urgent', checkRemoteIfUncached: true },
      {
        mode: 'pull',
        defaultRemote: 'origin',
        createLocalBranchIfMissing: false,
        autoStash: false,
        concurrency: 2,
      },
    );

    const byName = new Map(summary.results.map((r) => [r.repo.name, r]));
    expect(byName.get('unfetched-remote')?.status).toBe('unavailable');
    expect(byName.get('unfetched-remote')?.remoteOnly).toEqual({
      remote: 'origin',
      remoteBranch: 'hotfix/urgent',
    });
    expect(byName.get('other-repo')?.status).toBe('unavailable');
    expect(byName.get('other-repo')?.remoteOnly).toBeUndefined();
  });
});
