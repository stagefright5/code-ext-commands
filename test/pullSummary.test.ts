import { describe, expect, it } from 'vitest';
import {
  buildPullNotification,
  formatPullSummaryLines,
} from '../src/commands/git/pullSummary';
import type { PullAllSummary, PullRepoResult, WorkspaceRepo } from '../src/services/git';

function repo(name: string): WorkspaceRepo {
  return { name, rootPath: `/tmp/${name}`, refresh: async () => undefined };
}

function makeSummary(
  results: PullRepoResult[],
  overrides: Partial<PullAllSummary> = {},
): PullAllSummary {
  return {
    mode: 'rebase',
    targetLabel: 'develop',
    results,
    pulled: results.filter((r) => r.status === 'pulled'),
    upToDate: results.filter((r) => r.status === 'up-to-date'),
    unavailable: results.filter((r) => r.status === 'unavailable'),
    failed: results.filter((r) => r.status === 'failed'),
    remoteOnly: results.filter((r) => r.remoteOnly !== undefined),
    cancelled: false,
    ...overrides,
  };
}

describe('pullSummary formatting', () => {
  it('produces an info notification when all repos succeed', () => {
    const summary = makeSummary([
      { repo: repo('api'), status: 'pulled', message: 'Rebased develop' },
      { repo: repo('web'), status: 'up-to-date', message: 'Up to date' },
    ]);

    const notif = buildPullNotification(summary);
    expect(notif.severity).toBe('info');
    expect(notif.message).toContain('Pull (Rebase) "develop"');
    expect(notif.message).toContain('1 pulled, 1 up to date');
    expect(notif.offerCreateTrackingBranches).toBe(false);
  });

  it('produces a warning naming unavailable repos and offers tracking branch creation when remote-only repos exist', () => {
    const summary = makeSummary([
      { repo: repo('api'), status: 'pulled', message: 'Rebased develop' },
      {
        repo: repo('docs'),
        status: 'unavailable',
        message: "Branch 'develop' not found in repository",
      },
      {
        repo: repo('worker'),
        status: 'unavailable',
        message: "Remote 'origin/develop' exists, but no local tracking branch",
        remoteOnly: { remote: 'origin', remoteBranch: 'develop' },
      },
    ]);

    const notif = buildPullNotification(summary);
    expect(notif.severity).toBe('warning');
    expect(notif.message).toContain('1 pulled');
    expect(notif.message).toContain('Not possible on 2 repos');
    expect(notif.message).toContain('docs (branch not found)');
    expect(notif.message).toContain('worker (no local tracking branch)');
    expect(notif.offerCreateTrackingBranches).toBe(true);
    expect(notif.remoteOnlyCount).toBe(1);

    const lines = formatPullSummaryLines(summary);
    expect(lines.join('\n')).toContain('[Not possible / Unavailable] (2)');
    expect(lines.join('\n')).toContain('docs');
    expect(lines.join('\n')).toContain('worker');
  });

  it('produces an error notification when every repo fails', () => {
    const summary = makeSummary(
      [
        {
          repo: repo('api'),
          status: 'failed',
          message: 'CONFLICT (content): Merge conflict in index.ts',
          rawError: 'CONFLICT (content): Merge conflict in index.ts',
        },
      ],
      { mode: 'pull', targetLabel: 'main' },
    );

    const notif = buildPullNotification(summary);
    expect(notif.severity).toBe('error');
    expect(notif.message).toContain('Failed on 1 repo: api (conflict)');
  });
});
