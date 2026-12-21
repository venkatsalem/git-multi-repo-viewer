import React from 'react';
import { Star } from 'lucide-react';

/** Per-repo star shown in a repo header row. Clicking it never toggles the row. */
export const RepoStar: React.FC<{
  starred: boolean;
  onToggle: () => void;
}> = React.memo(({ starred, onToggle }) => (
  <button
    type="button"
    className="icon-btn repo-star"
    title={starred ? 'Starred — click to unstar' : 'Star this repo (pin it and filter to starred repos)'}
    aria-pressed={starred}
    style={{ padding: 2, color: starred ? 'var(--accent)' : 'var(--text-muted)' }}
    onClick={(e) => {
      e.stopPropagation();
      onToggle();
    }}
  >
    <Star size={12} fill={starred ? 'currentColor' : 'none'} />
  </button>
));

/** Toolbar toggle: show only starred repos in every tab. */
export const StarredOnlyButton: React.FC<{
  starredOnly: boolean;
  starredCount: number;
  onToggle: () => void;
}> = React.memo(({ starredOnly, starredCount, onToggle }) => (
  <button
    className={`icon-btn starred-only-btn ${starredOnly ? 'active' : ''}`}
    title={
      starredOnly
        ? `Showing only starred repos (${starredCount}) — click to show all`
        : starredCount > 0
          ? `Showing all repos — click to show only the ${starredCount} starred`
          : 'Star repos with the ☆ on a repo row, then click here to show only those'
    }
    aria-pressed={starredOnly}
    onClick={onToggle}
  >
    <Star size={14} fill={starredOnly ? 'currentColor' : 'none'} />
  </button>
));
