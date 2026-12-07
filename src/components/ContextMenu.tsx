import React, { useLayoutEffect, useRef, useState } from "react";

interface ContextMenuProps {
  x: number;
  y: number;
  children: React.ReactNode;
}

const VIEWPORT_MARGIN = 8;

/**
 * Viewport-aware context menu wrapper that clamps and flips menu coordinates
 * so long menus never clip past the right or bottom edge of the window.
 */
export function ContextMenu({ x, y, children }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y });

  useLayoutEffect(() => {
    const updatePosition = () => {
      const el = menuRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      let left = x;
      if (left + rect.width > vw - VIEWPORT_MARGIN) {
        left = Math.max(VIEWPORT_MARGIN, vw - rect.width - VIEWPORT_MARGIN);
      }
      if (left < VIEWPORT_MARGIN) {
        left = VIEWPORT_MARGIN;
      }

      let top = y;
      if (top + rect.height > vh - VIEWPORT_MARGIN) {
        // Prefer flipping upward above the pointer if there is room; otherwise clamp to viewport
        const flippedUp = y - rect.height;
        top =
          flippedUp >= VIEWPORT_MARGIN
            ? flippedUp
            : Math.max(VIEWPORT_MARGIN, vh - rect.height - VIEWPORT_MARGIN);
      }
      if (top < VIEWPORT_MARGIN) {
        top = VIEWPORT_MARGIN;
      }

      setPos({ left, top });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [x, y]);

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}
