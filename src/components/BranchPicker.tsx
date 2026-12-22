import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search } from 'lucide-react';
import { BranchEntry } from '../../shared/types';
import { BranchSource, setBranchSource, useBranchSource } from './branchSource';
import { useRepoBranches } from './useRepoBranches';
import { VirtualList } from './VirtualList';

export interface BranchPickerEntry {
  value: string;
  label: string;
}

export interface BranchPickerProps {
  /** The repository whose branches are listed. */
  repoPath: string;
  /** '' = the first fixed entry / nothing selected. */
  value: string;
  onChange: (value: string) => void;
  /** e.g. Current Branch, All Branches; listed first, selected by value. */
  fixedEntries?: BranchPickerEntry[];
  /** Prepended to a branch name to form the value (e.g. 'ref:'). */
  valuePrefix?: string;
  /** Unprefixed branch name to hide (e.g. the base branch in a target picker). */
  exclude?: string;
  placeholder?: string;
  title?: string;
  disabled?: boolean;
  ariaLabel?: string;
  refreshKey?: string | number;
  style?: React.CSSProperties;
}

type PickerRow =
  | {
      kind: 'fixed';
      key: string;
      value: string;
      label: string;
      selected: boolean;
    }
  | {
      kind: 'branch';
      key: string;
      branch: BranchEntry;
      isCurrent: boolean;
      selected: boolean;
    };

const EMPTY_FIXED_ENTRIES: BranchPickerEntry[] = [];
const ROW_HEIGHT = 30;
const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 4;
const MIN_SPACE_BELOW = 180;

interface PopoverPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

function initialMaxHeight(): number {
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  return Math.max(120, Math.floor(vh * 0.6));
}

interface BranchPickerRowProps {
  row: PickerRow;
  index: number;
  highlighted: boolean;
  onSelect: (row: PickerRow) => void;
  onHighlight: (index: number) => void;
}

const BranchPickerRow: React.FC<BranchPickerRowProps> = React.memo(
  ({ row, index, highlighted, onSelect, onHighlight }) => (
    <div
      className={`branch-picker-row${highlighted ? ' highlighted' : ''}${
        row.selected ? ' selected' : ''
      }`}
      role="option"
      aria-selected={row.selected}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={() => onHighlight(index)}
      onClick={() => onSelect(row)}
    >
      {row.kind === 'fixed' ? (
        <span className="branch-picker-row-name">{row.label}</span>
      ) : (
        <>
          <span className="branch-picker-row-name">{row.branch.name}</span>
          {row.branch.relativeDate && (
            <span className="branch-picker-row-date">
              {row.branch.relativeDate}
            </span>
          )}
          {row.isCurrent && <span className="branch-picker-tag">current</span>}
        </>
      )}
    </div>
  )
);

export const BranchPicker: React.FC<BranchPickerProps> = ({
  repoPath,
  value,
  onChange,
  fixedEntries = EMPTY_FIXED_ENTRIES,
  valuePrefix = '',
  exclude,
  placeholder,
  title,
  disabled = false,
  ariaLabel,
  refreshKey,
  style
}) => {
  const [source] = useBranchSource();
  const { current, local, remote, remoteLoaded, loading, error, reload } =
    useRepoBranches(repoPath, refreshKey);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const [pos, setPos] = useState<PopoverPosition>(() => ({
    left: 0,
    top: 0,
    width: 260,
    maxHeight: initialMaxHeight()
  }));

  const fieldRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const rawId = useId();
  const listboxId = `branch-picker-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const fixedMatch = fixedEntries.find((entry) => entry.value === value);
  const strippedValue =
    valuePrefix && value.startsWith(valuePrefix)
      ? value.slice(valuePrefix.length)
      : value;
  const displayBranch =
    value && !fixedMatch && strippedValue
      ? local.find((b) => b.name === strippedValue) ??
        remote.find((b) => b.name === strippedValue)
      : undefined;

  const rows = useMemo<PickerRow[]>(() => {
    const q = query.trim().toLowerCase();
    const out: PickerRow[] = [];
    const fixedValues = new Set(fixedEntries.map((entry) => entry.value));

    for (const entry of fixedEntries) {
      if (q && !entry.label.toLowerCase().includes(q)) continue;
      out.push({
        kind: 'fixed',
        key: `fixed:${entry.value}`,
        value: entry.value,
        label: entry.label,
        selected: entry.value === value
      });
    }

    // The currently selected branch is always listed right under the fixed
    // entries, even when it belongs to the other source, is excluded, or does
    // not match the current search.
    let selectedName = '';
    if (value && !fixedValues.has(value)) {
      selectedName = strippedValue;
    }
    if (selectedName) {
      const sourceList = source === 'remote' ? remote : local;
      const otherList = source === 'remote' ? local : remote;
      const found =
        sourceList.find((b) => b.name === selectedName) ??
        otherList.find((b) => b.name === selectedName);
      const branch: BranchEntry = found ?? {
        name: selectedName,
        relativeDate: '',
        timestamp: 0,
        syncStatus: 'local-only'
      };
      out.push({
        kind: 'branch',
        key: `selected:${branch.name}`,
        branch,
        isCurrent: branch.name === current,
        selected: true
      });
    }

    const activeList = source === 'remote' ? remote : local;
    for (const branch of activeList) {
      if (exclude && branch.name === exclude) continue;
      if (selectedName && branch.name === selectedName) continue;
      if (q && !branch.name.toLowerCase().includes(q)) continue;
      out.push({
        kind: 'branch',
        key: `branch:${branch.name}`,
        branch,
        isCurrent: branch.name === current,
        selected: `${valuePrefix}${branch.name}` === value
      });
    }
    return out;
  }, [
    fixedEntries,
    query,
    value,
    valuePrefix,
    strippedValue,
    source,
    local,
    remote,
    exclude,
    current
  ]);

  const clampedHighlight =
    rows.length === 0
      ? -1
      : highlightIndex < 0
        ? 0
        : Math.min(highlightIndex, rows.length - 1);

  const openPopover = useCallback(() => {
    if (disabled) return;
    setQuery('');
    setHighlightIndex(-1);
    setOpen(true);
  }, [disabled]);

  const closePopover = useCallback(() => {
    setOpen(false);
  }, []);

  const togglePopover = useCallback(() => {
    if (open) closePopover();
    else openPopover();
  }, [open, openPopover, closePopover]);

  // Close when the control becomes disabled while open.
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  // Focus the search box each time the popover opens.
  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
  }, [open]);

  // Close on outside mousedown.
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (fieldRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open]);

  const updatePosition = useCallback(() => {
    const field = fieldRef.current;
    if (!field) return;
    const popover = popoverRef.current;
    const rect = field.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = VIEWPORT_MARGIN;
    const gap = POPOVER_GAP;
    const viewportCap = Math.max(120, Math.floor(vh * 0.6));

    const maxWidth = Math.max(120, vw - margin * 2);
    const width = Math.min(Math.max(rect.width, 260), maxWidth);
    let left = rect.left;
    if (left + width > vw - margin) left = vw - width - margin;
    if (left < margin) left = margin;

    const belowSpace = vh - rect.bottom - gap - margin;
    const aboveSpace = rect.top - gap - margin;
    const flipAbove = belowSpace < MIN_SPACE_BELOW;
    const available = flipAbove ? aboveSpace : belowSpace;
    const maxHeight = Math.max(120, Math.min(viewportCap, available));
    const popHeight = popover
      ? Math.min(popover.getBoundingClientRect().height, maxHeight)
      : maxHeight;

    let top = flipAbove ? rect.top - gap - popHeight : rect.bottom + gap;
    if (top < margin) top = margin;
    if (top + popHeight > vh - margin) {
      top = Math.max(margin, vh - margin - popHeight);
    }
    setPos({ left, top, width, maxHeight });
  }, []);

  // Position the portal on open and keep it in sync with its own size.
  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    if (typeof ResizeObserver === 'undefined' || !popoverRef.current) return;
    const observer = new ResizeObserver(() => updatePosition());
    observer.observe(popoverRef.current);
    return () => observer.disconnect();
  }, [open, updatePosition]);

  // Reposition on window resize while open.
  useEffect(() => {
    if (!open) return;
    const onResize = () => updatePosition();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open, updatePosition]);

  // Start the highlight on the selected row once rows are available.
  useLayoutEffect(() => {
    if (!open) return;
    if (highlightIndex !== -1 || rows.length === 0) return;
    const selectedIndex = rows.findIndex((row) => row.selected);
    setHighlightIndex(selectedIndex >= 0 ? selectedIndex : 0);
  }, [open, rows, highlightIndex]);

  // Keep the highlighted row visible inside the virtualized scroll area.
  useEffect(() => {
    if (!open || clampedHighlight < 0) return;
    const scroller = document.getElementById(`${listboxId}-list`);
    if (!scroller) return;
    const rowTop = clampedHighlight * ROW_HEIGHT;
    const rowBottom = rowTop + ROW_HEIGHT;
    if (rowTop < scroller.scrollTop) {
      scroller.scrollTop = rowTop;
    } else if (rowBottom > scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = rowBottom - scroller.clientHeight;
    }
  }, [open, clampedHighlight, listboxId]);

  const selectRow = useCallback(
    (row: PickerRow) => {
      onChange(row.kind === 'fixed' ? row.value : `${valuePrefix}${row.branch.name}`);
      setOpen(false);
      fieldRef.current?.focus();
    },
    [onChange, valuePrefix]
  );

  const handleRowHighlight = useCallback((index: number) => {
    setHighlightIndex(index);
  }, []);

  const chooseSource = useCallback((next: BranchSource) => {
    setBranchSource(next);
    setHighlightIndex(-1);
  }, []);

  const getRowKey = useCallback((row: PickerRow) => row.key, []);

  const renderRow = useCallback(
    (row: PickerRow, index: number) => (
      <BranchPickerRow
        row={row}
        index={index}
        highlighted={index === clampedHighlight}
        onSelect={selectRow}
        onHighlight={handleRowHighlight}
      />
    ),
    [clampedHighlight, selectRow, handleRowHighlight]
  );

  const onFieldKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!open) openPopover();
        else searchRef.current?.focus();
      } else if (e.key === 'Escape' && open) {
        e.preventDefault();
        e.stopPropagation();
        closePopover();
      }
    },
    [open, openPopover, closePopover]
  );

  const onPopoverKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (rows.length === 0) return;
        setHighlightIndex((prev) => {
          const cur = prev < 0 ? -1 : Math.min(prev, rows.length - 1);
          return Math.min(rows.length - 1, cur + 1);
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (rows.length === 0) return;
        setHighlightIndex((prev) => {
          const cur = prev < 0 ? 0 : Math.min(prev, rows.length - 1);
          return Math.max(0, cur - 1);
        });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (clampedHighlight >= 0 && clampedHighlight < rows.length) {
          selectRow(rows[clampedHighlight]);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePopover();
        fieldRef.current?.focus();
      } else if (e.key === 'Tab') {
        closePopover();
      }
    },
    [rows, clampedHighlight, selectRow, closePopover]
  );

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setQuery(e.target.value);
      setHighlightIndex(0);
    },
    []
  );

  let fieldContent: React.ReactNode;
  if (fixedMatch) {
    fieldContent = (
      <span className="branch-picker-field-label">{fixedMatch.label}</span>
    );
  } else if (value) {
    fieldContent = (
      <>
        <span className="branch-picker-field-label">
          {displayBranch ? displayBranch.name : strippedValue}
        </span>
        {displayBranch?.relativeDate && (
          <span className="branch-picker-field-date">
            {displayBranch.relativeDate}
          </span>
        )}
      </>
    );
  } else {
    fieldContent = (
      <span className="branch-picker-field-placeholder">{placeholder ?? ''}</span>
    );
  }

  let listArea: React.ReactNode;
  if (error) {
    listArea = (
      <div id={listboxId} className="branch-picker-state" role="status">
        <span>Could not load branches.</span>
        <button type="button" className="mini-btn" onClick={reload}>
          Retry
        </button>
      </div>
    );
  } else if (source === 'remote' && !remoteLoaded) {
    listArea = (
      <div id={listboxId} className="branch-picker-state" role="status">
        Loading remote branches…
      </div>
    );
  } else if (loading) {
    listArea = (
      <div id={listboxId} className="branch-picker-state" role="status">
        Loading branches…
      </div>
    );
  } else if (rows.length === 0) {
    listArea = (
      <div id={listboxId} className="branch-picker-state" role="status">
        No matching branches.
      </div>
    );
  } else {
    listArea = (
      <div
        id={listboxId}
        className="branch-picker-list-wrap"
        role="listbox"
        aria-label={ariaLabel ?? title ?? 'Branches'}
      >
        <VirtualList
          id={`${listboxId}-list`}
          className="branch-picker-list"
          style={{ flex: '1 1 auto', minHeight: 0 }}
          items={rows}
          rowHeight={ROW_HEIGHT}
          getKey={getRowKey}
          renderItem={renderRow}
        />
      </div>
    );
  }

  return (
    <>
      <button
        ref={fieldRef}
        type="button"
        role="combobox"
        className="branch-picker-field"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel ?? title}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        style={style}
        onClick={togglePopover}
        onKeyDown={onFieldKeyDown}
      >
        {fieldContent}
        <ChevronDown
          size={12}
          className="branch-picker-caret"
          aria-hidden="true"
        />
      </button>
      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="branch-picker-popover"
            style={{
              left: pos.left,
              top: pos.top,
              width: pos.width,
              maxHeight: pos.maxHeight
            }}
            onKeyDown={onPopoverKeyDown}
          >
            <div
              className="branch-picker-switch"
              role="group"
              aria-label="Branch source"
            >
              <button
                type="button"
                className={source === 'local' ? 'active' : ''}
                aria-pressed={source === 'local'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => chooseSource('local')}
              >
                Local
              </button>
              <button
                type="button"
                className={source === 'remote' ? 'active' : ''}
                aria-pressed={source === 'remote'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => chooseSource('remote')}
              >
                Remote
              </button>
            </div>
            <div className="branch-picker-search">
              <Search size={12} style={{ color: 'var(--text-muted)' }} />
              <input
                ref={searchRef}
                autoFocus
                value={query}
                onChange={handleSearchChange}
                placeholder="Search branches…"
                aria-label="Search branches"
                spellCheck={false}
              />
            </div>
            {listArea}
          </div>,
          document.body
        )}
    </>
  );
};
