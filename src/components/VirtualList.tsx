import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

interface VirtualListProps<T> {
  items: T[];
  /** Fixed row height in px. When omitted, estimatedRowHeight is used with measurement. */
  rowHeight?: number;
  /** Estimated height in px for variable-height rows (measured dynamically after mount). */
  estimatedRowHeight?: number;
  overscan?: number;
  className?: string;
  id?: string;
  style?: React.CSSProperties;
  getKey: (item: T, index: number) => React.Key;
  renderItem: (item: T, index: number) => React.ReactNode;
  /** Rendered after the last row, inside the scroll container. */
  footer?: React.ReactNode;
}

function findRange(
  offsets: number[],
  total: number,
  viewportStart: number,
  viewportEnd: number,
  overscan: number
): [number, number] {
  if (total === 0) return [0, 0];
  let lo = 0;
  let hi = total - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] <= viewportStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const start = Math.max(0, lo - overscan);

  let endIdx = lo;
  while (endIdx < total && offsets[endIdx] < viewportEnd) {
    endIdx += 1;
  }
  const end = Math.min(total, endIdx + overscan);
  return [start, end];
}

export function VirtualList<T>({
  items,
  rowHeight,
  estimatedRowHeight = 40,
  overscan = 15,
  className,
  id,
  style,
  getKey,
  renderItem,
  footer
}: VirtualListProps<T>): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const heightCacheRef = useRef<Map<React.Key, number>>(new Map());
  const [, setMeasureTick] = useState(0);

  const isFixed = typeof rowHeight === 'number' && rowHeight > 0;
  const fallbackHeight = isFixed ? rowHeight! : estimatedRowHeight;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 600);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const next = entry.contentRect.height;
        if (next > 0) setViewportHeight(next);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rafRef = useRef(0);
  const onScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el || rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      if (containerRef.current) {
        setScrollTop(containerRef.current.scrollTop);
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  // Build cumulative offsets for variable mode (or O(1) math for fixed mode).
  let totalHeight = 0;
  let start = 0;
  let end = 0;
  let topPad = 0;
  let bottomPad = 0;
  let maxScrollTop = 0;

  if (isFixed) {
    totalHeight = items.length * fallbackHeight;
    maxScrollTop = Math.max(0, totalHeight - viewportHeight);
    const effectiveScrollTop = Math.min(scrollTop, maxScrollTop);
    start = Math.min(
      items.length,
      Math.max(0, Math.floor(effectiveScrollTop / fallbackHeight) - overscan)
    );
    end = Math.max(
      start,
      Math.min(
        items.length,
        Math.ceil((effectiveScrollTop + viewportHeight) / fallbackHeight) + overscan
      )
    );
    topPad = start * fallbackHeight;
    bottomPad = Math.max(0, totalHeight - end * fallbackHeight);
  } else {
    const offsets = new Array<number>(items.length + 1);
    offsets[0] = 0;
    const cache = heightCacheRef.current;
    for (let i = 0; i < items.length; i += 1) {
      const k = getKey(items[i], i);
      const h = cache.get(k) ?? fallbackHeight;
      offsets[i + 1] = offsets[i] + h;
    }
    totalHeight = offsets[items.length];
    maxScrollTop = Math.max(0, totalHeight - viewportHeight);
    const effectiveScrollTop = Math.min(scrollTop, maxScrollTop);
    [start, end] = findRange(
      offsets,
      items.length,
      effectiveScrollTop,
      effectiveScrollTop + viewportHeight,
      overscan
    );
    topPad = offsets[start] ?? 0;
    bottomPad = Math.max(0, totalHeight - (offsets[end] ?? totalHeight));
  }

  // Clamp DOM scrollTop and state when filtering shrinks the list below the current scroll position.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const domMax = Math.max(maxScrollTop, el.scrollHeight - el.clientHeight);
    if (el.scrollTop > domMax) {
      el.scrollTop = domMax;
      setScrollTop(domMax);
    }
  }, [maxScrollTop, totalHeight, viewportHeight]);

  const measureRef = useCallback(
    (key: React.Key) => (node: HTMLDivElement | null) => {
      if (isFixed || !node) return;
      const h = node.getBoundingClientRect().height;
      if (h > 0 && Math.abs((heightCacheRef.current.get(key) ?? 0) - h) > 0.5) {
        heightCacheRef.current.set(key, h);
        setMeasureTick((t) => t + 1);
      }
    },
    [isFixed]
  );

  // Prune stale keys periodically when list shrinks dramatically.
  useEffect(() => {
    if (isFixed || heightCacheRef.current.size <= items.length * 2 + 100) return;
    const valid = new Set<React.Key>();
    for (let i = 0; i < items.length; i += 1) {
      valid.add(getKey(items[i], i));
    }
    for (const k of heightCacheRef.current.keys()) {
      if (!valid.has(k)) heightCacheRef.current.delete(k);
    }
  }, [isFixed, items, getKey]);

  const visible: React.ReactNode[] = [];
  for (let i = start; i < end; i += 1) {
    const item = items[i];
    const key = getKey(item, i);
    if (isFixed) {
      visible.push(
        <React.Fragment key={key}>{renderItem(item, i)}</React.Fragment>
      );
    } else {
      visible.push(
        <div key={key} ref={measureRef(key)}>
          {renderItem(item, i)}
        </div>
      );
    }
  }

  return (
    <div
      ref={containerRef}
      id={id}
      className={className}
      style={{ overflowY: 'auto', ...style }}
      onScroll={onScroll}
    >
      {topPad > 0 && <div style={{ height: topPad }} aria-hidden="true" />}
      {visible}
      {bottomPad > 0 && <div style={{ height: bottomPad }} aria-hidden="true" />}
      {footer}
    </div>
  );
}

/**
 * Windows a long list inside the nearest `.sidebar-scroll` ancestor without
 * creating a nested scroll container. Below `threshold`, all rows render as-is.
 */
export function useParentVirtualWindow(
  anchorRef: React.RefObject<HTMLDivElement | null>,
  count: number,
  rowHeight = 24,
  threshold = 200,
  overscan = 25
): { start: number; end: number; topPad: number; bottomPad: number } {
  const active = count > threshold;
  const [range, setRange] = useState<[number, number]>([
    0,
    Math.min(count, threshold)
  ]);

  useLayoutEffect(() => {
    if (!active) return;
    const anchor = anchorRef.current;
    if (!anchor) return;
    const scroller = anchor.closest('.sidebar-scroll') as HTMLElement | null;
    if (!scroller) {
      setRange([0, count]);
      return;
    }

    let raf = 0;
    const recompute = () => {
      const scrollerRect = scroller.getBoundingClientRect();
      const anchorRect = anchor.getBoundingClientRect();
      const offsetInScroller = anchorRect.top - scrollerRect.top;
      const visibleTop = Math.max(0, -offsetInScroller);
      const visibleBottom = Math.max(0, scroller.clientHeight - offsetInScroller);
      const nextStart = Math.max(0, Math.floor(visibleTop / rowHeight) - overscan);
      const nextEnd = Math.min(
        count,
        Math.ceil(visibleBottom / rowHeight) + overscan
      );
      setRange((prev) =>
        prev[0] === nextStart && prev[1] === nextEnd ? prev : [nextStart, nextEnd]
      );
    };

    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        recompute();
      });
    };

    recompute();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(scroller);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      scroller.removeEventListener('scroll', schedule);
      ro.disconnect();
    };
  }, [active, anchorRef, count, rowHeight, overscan]);

  if (!active) {
    return { start: 0, end: count, topPad: 0, bottomPad: 0 };
  }

  const start = Math.min(range[0], count);
  const end = Math.min(Math.max(range[1], start), count);
  return {
    start,
    end,
    topPad: start * rowHeight,
    bottomPad: Math.max(0, (count - end) * rowHeight)
  };
}
