import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BranchEntry } from '../../shared/types';

export const RECENT_BRANCH_DAYS = 30;
export const OLDER_BRANCH_PAGE = 100;

const SHOW_MORE_VALUE = '__gmrv_show_more_branches__';
const SHOW_ALL_VALUE = '__gmrv_show_all_branches__';

export interface RecentBranchWindow {
  /** Branches to render: recent ones, any older ones revealed so far, and `keep`. */
  shown: BranchEntry[];
  /** Older branches still hidden. */
  hiddenCount: number;
  showMore: () => void;
  showAll: () => void;
  /**
   * For `<select onChange>`: returns true when the value was one of the
   * "show more" placeholder options (already handled, don't select it).
   */
  consumeSelectValue: (value: string) => boolean;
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
  const consumeSelectValue = useCallback(
    (value: string) => {
      if (value === SHOW_MORE_VALUE) {
        showMore();
        return true;
      }
      if (value === SHOW_ALL_VALUE) {
        showAll();
        return true;
      }
      return false;
    },
    [showMore, showAll]
  );

  return { shown, hiddenCount, showMore, showAll, consumeSelectValue };
}

/** `<optgroup>` of remote branches plus "show more" entries for a native `<select>`. */
export const RemoteBranchOptions: React.FC<{
  view: RecentBranchWindow;
  keyPrefix: string;
  exclude?: string;
  valuePrefix?: string;
  labelPrefix?: string;
}> = ({ view, keyPrefix, exclude, valuePrefix = '', labelPrefix = '' }) => {
  const items = exclude ? view.shown.filter((b) => b.name !== exclude) : view.shown;
  if (items.length === 0 && view.hiddenCount === 0) return null;
  const label =
    view.hiddenCount > 0
      ? `Remote Branches (last ${RECENT_BRANCH_DAYS} days, recent first)`
      : 'Remote Branches (recent first)';
  return (
    <optgroup label={label}>
      {items.map((b) => (
        <option key={`${keyPrefix}:${b.name}`} value={`${valuePrefix}${b.name}`}>
          {labelPrefix}
          {b.name}
          {b.relativeDate ? ` (${b.relativeDate})` : ''}
        </option>
      ))}
      {view.hiddenCount > 0 && (
        <option value={SHOW_MORE_VALUE}>
          {`▸ Show ${Math.min(OLDER_BRANCH_PAGE, view.hiddenCount)} more older branches (${view.hiddenCount} hidden)`}
        </option>
      )}
      {view.hiddenCount > OLDER_BRANCH_PAGE && (
        <option value={SHOW_ALL_VALUE}>{`▸ Show all ${view.hiddenCount} older branches`}</option>
      )}
    </optgroup>
  );
};
