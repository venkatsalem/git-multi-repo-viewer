import { useCallback, useEffect, useMemo, useState } from 'react';
import { BranchEntry } from '../../shared/types';

export const RECENT_BRANCH_DAYS = 30;
export const OLDER_BRANCH_PAGE = 100;

export interface RecentBranchWindow {
  /** Branches to render: recent ones, any older ones revealed so far, and `keep`. */
  shown: BranchEntry[];
  /** Older branches still hidden. */
  hiddenCount: number;
  showMore: () => void;
  showAll: () => void;
}

/**
 * Repos with thousands of remote branches make every branch list and dropdown
 * heavy, so only branches whose tip moved in the last RECENT_BRANCH_DAYS are
 * shown at first, and older ones are revealed OLDER_BRANCH_PAGE at a time.
 * `branches` must be sorted newest first. A non-empty `query` searches all of
 * them, and names in `keep` (e.g. the selected branch) are always included.
 */
export function useRecentBranches(
  branches: BranchEntry[],
  options?: { query?: string; keep?: string[] }
): RecentBranchWindow {
  const [extra, setExtra] = useState(0);
  useEffect(() => setExtra(0), [branches]);

  const query = options?.query?.trim().toLowerCase() ?? '';
  const keepKey = (options?.keep ?? []).filter(Boolean).join('\u0000');

  const recentCount = useMemo(() => {
    const cutoff = Math.floor(Date.now() / 1000) - RECENT_BRANCH_DAYS * 86400;
    let n = 0;
    while (n < branches.length && (branches[n].timestamp === 0 || branches[n].timestamp >= cutoff)) {
      n += 1;
    }
    return n;
  }, [branches]);

  const { shown, hiddenCount } = useMemo(() => {
    if (query) {
      return {
        shown: branches.filter((b) => b.name.toLowerCase().includes(query)),
        hiddenCount: 0
      };
    }
    const visible = Math.min(branches.length, recentCount + extra);
    const head = branches.slice(0, visible);
    const keep = new Set(keepKey ? keepKey.split('\u0000') : []);
    for (const b of head) keep.delete(b.name);
    const kept = keep.size > 0 ? branches.slice(visible).filter((b) => keep.has(b.name)) : [];
    return {
      shown: kept.length > 0 ? [...head, ...kept] : head,
      hiddenCount: branches.length - visible - kept.length
    };
  }, [branches, query, recentCount, extra, keepKey]);

  const showMore = useCallback(() => setExtra((n) => n + OLDER_BRANCH_PAGE), []);
  const showAll = useCallback(() => setExtra(Number.MAX_SAFE_INTEGER / 2), []);

  return { shown, hiddenCount, showMore, showAll };
}
