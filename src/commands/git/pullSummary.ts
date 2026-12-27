import type { PullAllSummary, PullRepoResult } from '../../services/git/types';

export interface NotificationDescriptor {
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly offerCreateTrackingBranches: boolean;
  readonly remoteOnlyCount: number;
}

const MAX_INLINE_REPOS = 4;

function formatRepoNameList(
  results: readonly PullRepoResult[],
  includeShortReason = false,
): string {
  const shown = results.slice(0, MAX_INLINE_REPOS).map((r) => {
    if (!includeShortReason) {
      return r.repo.name;
    }
    const shortReason = shortenReason(r);
    return shortReason ? `${r.repo.name} (${shortReason})` : r.repo.name;
  });

  const remaining = results.length - shown.length;
  if (remaining > 0) {
    shown.push(`+${remaining} more`);
  }

  return shown.join(', ');
}

function shortenReason(result: PullRepoResult): string {
  if (result.remoteOnly) {
    return 'no local tracking branch';
  }
  const msg = result.message;
  if (/not found/i.test(msg)) {
    return 'branch not found';
  }
  if (/no remotes configured/i.test(msg)) {
    return 'no remotes';
  }
  if (/detached HEAD/i.test(msg)) {
    return 'detached HEAD';
  }
  if (/no upstream/i.test(msg)) {
    return 'no upstream';
  }
  if (/diverged/i.test(msg)) {
    return 'diverged';
  }
  if (/conflict/i.test(msg)) {
    return 'conflict';
  }
  if (msg.length <= 45) {
    return msg;
  }
  return `${msg.slice(0, 42)}...`;
}

export function buildPullNotification(summary: PullAllSummary): NotificationDescriptor {
  const opName = summary.mode === 'rebase' ? 'Pull (Rebase)' : 'Pull';
  const prefix = `${opName} "${summary.targetLabel}"`;
  const total = summary.results.length;
  const pulledCount = summary.pulled.length;
  const upToDateCount = summary.upToDate.length;
  const unavailableCount = summary.unavailable.length;
  const failedCount = summary.failed.length;
  const remoteOnlyCount = summary.remoteOnly.length;

  if (summary.cancelled) {
    return {
      severity: 'warning',
      message: `${prefix} cancelled (${pulledCount} pulled, ${upToDateCount} up to date).`,
      offerCreateTrackingBranches: false,
      remoteOnlyCount: 0,
    };
  }

  const okParts: string[] = [];
  if (pulledCount > 0) {
    okParts.push(`${pulledCount} pulled`);
  }
  if (upToDateCount > 0) {
    okParts.push(`${upToDateCount} up to date`);
  }

  // Everything succeeded cleanly
  if (unavailableCount === 0 && failedCount === 0) {
    if (pulledCount === 0) {
      return {
        severity: 'info',
        message: `${prefix}: All ${total} repo${total === 1 ? '' : 's'} already up to date.`,
        offerCreateTrackingBranches: false,
        remoteOnlyCount: 0,
      };
    }

    return {
      severity: 'info',
      message: `${prefix}: ${okParts.join(', ')} across ${total} repo${total === 1 ? '' : 's'}.`,
      offerCreateTrackingBranches: false,
      remoteOnlyCount: 0,
    };
  }

  const problemParts: string[] = [];
  if (unavailableCount > 0) {
    problemParts.push(
      `Not possible on ${unavailableCount} repo${unavailableCount === 1 ? '' : 's'}: ${formatRepoNameList(summary.unavailable, true)}`,
    );
  }
  if (failedCount > 0) {
    problemParts.push(
      `Failed on ${failedCount} repo${failedCount === 1 ? '' : 's'}: ${formatRepoNameList(summary.failed, true)}`,
    );
  }

  const okSummary = okParts.length > 0 ? `${okParts.join(', ')}. ` : '';
  const severity: NotificationDescriptor['severity'] =
    failedCount > 0 && pulledCount === 0 && upToDateCount === 0 ? 'error' : 'warning';

  return {
    severity,
    message: `${prefix}: ${okSummary}${problemParts.join('. ')}.`,
    offerCreateTrackingBranches: remoteOnlyCount > 0,
    remoteOnlyCount,
  };
}

export function formatPullSummaryLines(summary: PullAllSummary): string[] {
  const opName = summary.mode === 'rebase' ? 'Pull (Rebase)' : 'Pull';
  const lines: string[] = [
    `=== ${opName} "${summary.targetLabel}" (${summary.results.length} repo${summary.results.length === 1 ? '' : 's'}) ===`,
    `Summary: ${summary.pulled.length} pulled | ${summary.upToDate.length} up to date | ${summary.unavailable.length} unavailable | ${summary.failed.length} failed${summary.cancelled ? ' (cancelled)' : ''}`,
  ];

  const sections: Array<{ title: string; items: readonly PullRepoResult[] }> = [
    { title: 'Pulled', items: summary.pulled },
    { title: 'Up to date', items: summary.upToDate },
    { title: 'Not possible / Unavailable', items: summary.unavailable },
    { title: 'Failed', items: summary.failed },
  ];

  for (const section of sections) {
    if (section.items.length === 0) {
      continue;
    }
    lines.push('');
    lines.push(`[${section.title}] (${section.items.length})`);
    for (const item of section.items) {
      lines.push(`  - ${item.repo.name}: ${item.message}`);
      if (item.rawError) {
        for (const errLine of item.rawError.split(/\r?\n/).slice(0, 8)) {
          if (errLine.trim()) {
            lines.push(`      ${errLine}`);
          }
        }
      }
    }
  }

  return lines;
}
