import { useEffect, type ReactElement } from "react";
import type { DragCursorProps } from "./drag-cursor";

export type { DragCursorProps, ResizeDragCursor } from "./drag-cursor";

/**
 * The page keeps the resize cursor for the whole drag, however far the pointer outruns the handle.
 * Dragging past the viewport edge can scroll the page sideways, so that is undone as well.
 */
export function DragCursor({ dragging, cursor }: DragCursorProps): ReactElement | null {
  useEffect(() => {
    if (!dragging) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = cursor;
    return () => {
      document.body.style.cursor = previous;
    };
  }, [cursor, dragging]);
  useEffect(() => {
    if (!dragging) return;
    const reset = () => {
      if (window.scrollX !== 0) window.scrollTo(0, window.scrollY);
    };
    reset();
    window.addEventListener("scroll", reset, { passive: true });
    return () => window.removeEventListener("scroll", reset);
  }, [dragging]);
  return null;
}
