import React, { useMemo, useRef } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  MoreHorizontal
} from 'lucide-react';
import {
  buildCompactTree,
  collectAllDirIds,
  GenericTreeNode
} from '../utils/treeBuilder';
import { useParentVirtualWindow } from './VirtualList';

export type ViewMode = 'tree' | 'list';

export function getTreeDirKeys<T>(
  items: T[],
  getPath: (item: T) => string,
  dirKeyPrefix: string
): string[] {
  const tree = buildCompactTree(items, getPath, true);
  return collectAllDirIds(tree).map((id) => `${dirKeyPrefix}:${id}`);
}

interface TreeOrListRendererProps<T> {
  items: T[];
  viewMode: ViewMode;
  getKey: (item: T) => string;
  getPath: (item: T) => string;
  selectedKey: string | null;
  expandedDirs: Set<string>;
  onToggleDir: (dirKey: string) => void;
  dirKeyPrefix: string;
  onSelect: (item: T) => void;
  onItemContextMenu?: (e: React.MouseEvent, item: T) => void;
  renderPrefix?: (item: T) => React.ReactNode;
  renderSuffix?: (item: T) => React.ReactNode;
  renderActions?: (item: T) => React.ReactNode;
}

type FlatRow<T> =
  | {
      kind: 'dir';
      key: string;
      path: string;
      name: string;
      depth: number;
      expanded: boolean;
    }
  | {
      kind: 'file';
      item: T;
      depth: number;
      name: string;
      path: string;
    };

function TreeOrListRendererInner<T>({
  items,
  viewMode,
  getKey,
  getPath,
  selectedKey,
  expandedDirs,
  onToggleDir,
  dirKeyPrefix,
  onSelect,
  onItemContextMenu,
  renderPrefix,
  renderSuffix,
  renderActions
}: TreeOrListRendererProps<T>): React.ReactElement {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const getPathRef = useRef(getPath);
  getPathRef.current = getPath;

  const tree = useMemo(
    () =>
      viewMode === 'tree'
        ? buildCompactTree(items, (item) => getPathRef.current(item), true)
        : [],
    [items, viewMode]
  );

  const flatRows = useMemo<FlatRow<T>[]>(() => {
    if (viewMode === 'list') {
      return items.map((item) => ({
        kind: 'file',
        item,
        depth: 0,
        name: '',
        path: getPathRef.current(item)
      }));
    }
    const out: FlatRow<T>[] = [];
    const visit = (node: GenericTreeNode<T>, depth: number) => {
      if (node.kind === 'dir') {
        const fullDirKey = `${dirKeyPrefix}:${node.id}`;
        const expanded = expandedDirs.has(fullDirKey);
        out.push({
          kind: 'dir',
          key: fullDirKey,
          path: node.path,
          name: node.name,
          depth,
          expanded
        });
        if (expanded) {
          for (const child of node.children) {
            visit(child, depth + 1);
          }
        }
      } else {
        out.push({
          kind: 'file',
          item: node.item!,
          depth,
          name: node.name,
          path: node.path
        });
      }
    };
    for (const root of tree) {
      visit(root, 0);
    }
    return out;
  }, [viewMode, items, tree, expandedDirs, dirKeyPrefix]);

  const { start, end, topPad, bottomPad } = useParentVirtualWindow(
    anchorRef,
    flatRows.length,
    24,
    200,
    25
  );

  const renderRowActions = (item: T) => {
    if (!renderActions && !onItemContextMenu) return null;
    return (
      <div className="row-actions" onClick={(e) => e.stopPropagation()}>
        {renderActions?.(item)}
        {onItemContextMenu && (
          <button
            type="button"
            className="mini-btn row-action-icon"
            title="More actions (or right-click)"
            aria-label="More actions"
            onClick={(e) => {
              e.stopPropagation();
              onItemContextMenu(e, item);
            }}
          >
            <MoreHorizontal size={12} />
          </button>
        )}
      </div>
    );
  };

  const rendered: React.ReactNode[] = [];
  for (let i = start; i < end; i += 1) {
    const row = flatRows[i];
    if (viewMode === 'list' && row.kind === 'file') {
      const fullPath = getPath(row.item);
      const slashIdx = fullPath.lastIndexOf('/');
      const fileName = slashIdx >= 0 ? fullPath.slice(slashIdx + 1) : fullPath;
      const dirPart = slashIdx >= 0 ? fullPath.slice(0, slashIdx) : '';
      const key = getKey(row.item);
      rendered.push(
        <div
          key={key}
          className={`tree-row ${selectedKey === key ? 'selected' : ''}`}
          style={{ paddingLeft: 28 }}
          onClick={() => onSelect(row.item)}
          onContextMenu={(e) => onItemContextMenu?.(e, row.item)}
          title={fullPath}
        >
          {renderPrefix?.(row.item)}
          <FileCode2
            size={14}
            style={{ flexShrink: 0, color: 'var(--text-secondary)' }}
          />
          <span className="tree-label">
            {fileName}
            {dirPart && <span className="tree-subpath">{dirPart}</span>}
          </span>
          {renderSuffix?.(row.item)}
          {renderRowActions(row.item)}
        </div>
      );
      continue;
    }

    const indent = 12 + row.depth * 14;
    if (row.kind === 'dir') {
      rendered.push(
        <div
          key={row.key}
          className="tree-row"
          style={{ paddingLeft: indent }}
          onClick={() => onToggleDir(row.key)}
          title={row.path}
        >
          {row.expanded ? (
            <ChevronDown
              size={13}
              style={{ flexShrink: 0, color: 'var(--text-secondary)' }}
            />
          ) : (
            <ChevronRight
              size={13}
              style={{ flexShrink: 0, color: 'var(--text-secondary)' }}
            />
          )}
          {row.expanded ? (
            <FolderOpen
              size={14}
              style={{ flexShrink: 0, color: 'var(--folder-color)' }}
            />
          ) : (
            <Folder
              size={14}
              style={{ flexShrink: 0, color: 'var(--folder-color)' }}
            />
          )}
          <span className="tree-label" style={{ color: 'var(--text-primary)' }}>
            {row.name}
          </span>
        </div>
      );
    } else {
      const key = getKey(row.item);
      rendered.push(
        <div
          key={key}
          className={`tree-row ${selectedKey === key ? 'selected' : ''}`}
          style={{ paddingLeft: indent + 16 }}
          onClick={() => onSelect(row.item)}
          onContextMenu={(e) => onItemContextMenu?.(e, row.item)}
          title={row.path}
        >
          {renderPrefix?.(row.item)}
          <FileCode2
            size={14}
            style={{ flexShrink: 0, color: 'var(--text-secondary)' }}
          />
          <span className="tree-label">{row.name}</span>
          {renderSuffix?.(row.item)}
          {renderRowActions(row.item)}
        </div>
      );
    }
  }

  return (
    <div ref={anchorRef}>
      {topPad > 0 && <div style={{ height: topPad }} aria-hidden="true" />}
      {rendered}
      {bottomPad > 0 && <div style={{ height: bottomPad }} aria-hidden="true" />}
    </div>
  );
}

export const TreeOrListRenderer = React.memo(
  TreeOrListRendererInner
) as typeof TreeOrListRendererInner;
