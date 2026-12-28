import { useState, useEffect, useRef } from "react";

export type PanelKey = "left" | "main" | "right";
export type CollapsedPanels = Record<PanelKey, boolean>;

const DEFAULT_LEFT_WIDTH = 320;
const DEFAULT_RIGHT_WIDTH = 384;
export const MIN_LEFT_WIDTH = 220;
export const MIN_RIGHT_WIDTH = 260;
const MIN_MAIN_WIDTH = 320;
export const COLLAPSED_RAIL_WIDTH = 40;
const KEYBOARD_RESIZE_STEP = 16;

function clampPanelWidth(
  value: number,
  minWidth: number,
  otherReserved: number,
  containerWidth: number,
) {
  const maxWidth =
    containerWidth > 0
      ? Math.max(minWidth, containerWidth - otherReserved)
      : value;
  return Math.round(Math.min(Math.max(value, minWidth), maxWidth));
}

export function getOtherReservedWidth(
  side: "left" | "right",
  widths: { left: number; right: number },
  collapsed: CollapsedPanels,
) {
  if (side === "left") {
    if (!collapsed.main) {
      return (
        MIN_MAIN_WIDTH +
        (collapsed.right ? COLLAPSED_RAIL_WIDTH : widths.right)
      );
    }
    return collapsed.right ? 0 : COLLAPSED_RAIL_WIDTH + MIN_RIGHT_WIDTH;
  }
  return (
    MIN_MAIN_WIDTH + (collapsed.left ? COLLAPSED_RAIL_WIDTH : widths.left)
  );
}

export function clampOpenWidths(
  widths: { left: number; right: number },
  collapsed: CollapsedPanels,
  containerWidth: number,
) {
  if (containerWidth < 1024) return widths;
  if (!collapsed.left && !collapsed.main && !collapsed.right) {
    if (widths.left + widths.right <= containerWidth - MIN_MAIN_WIDTH) {
      return widths;
    }
    const left = clampPanelWidth(
      widths.left,
      MIN_LEFT_WIDTH,
      widths.right + MIN_MAIN_WIDTH,
      containerWidth,
    );
    const right = clampPanelWidth(
      widths.right,
      MIN_RIGHT_WIDTH,
      left + MIN_MAIN_WIDTH,
      containerWidth,
    );
    return left === widths.left && right === widths.right
      ? widths
      : { left, right };
  }
  if (!collapsed.left && (!collapsed.main || !collapsed.right)) {
    const left = clampPanelWidth(
      widths.left,
      MIN_LEFT_WIDTH,
      getOtherReservedWidth("left", widths, collapsed),
      containerWidth,
    );
    return left === widths.left ? widths : { ...widths, left };
  }
  if (!collapsed.right && !collapsed.main) {
    const right = clampPanelWidth(
      widths.right,
      MIN_RIGHT_WIDTH,
      getOtherReservedWidth("right", widths, collapsed),
      containerWidth,
    );
    return right === widths.right ? widths : { ...widths, right };
  }
  return widths;
}

export function useResizablePanels() {
  const layoutRef = useRef<HTMLDivElement>(null);
  const [panelWidths, setPanelWidths] = useState({
    left: DEFAULT_LEFT_WIDTH,
    right: DEFAULT_RIGHT_WIDTH,
  });
  const [collapsed, setCollapsed] = useState<CollapsedPanels>({
    left: false,
    main: false,
    right: false,
  });
  const collapsedRef = useRef(collapsed);
  const [dragging, setDragging] = useState<"left" | "right" | null>(null);
  const dragRef = useRef<{
    side: "left" | "right";
    startX: number;
    startWidth: number;
  } | null>(null);

  useEffect(() => {
    const clampToViewport = () => {
      const width = layoutRef.current?.clientWidth ?? 0;
      if (width < 1024) return;
      setPanelWidths((prev) =>
        clampOpenWidths(prev, collapsedRef.current, width),
      );
    };
    window.addEventListener("resize", clampToViewport);
    return () => window.removeEventListener("resize", clampToViewport);
  }, []);

  const updateCollapsed = (
    updater: (prev: CollapsedPanels) => CollapsedPanels,
  ) => {
    const prev = collapsedRef.current;
    const next = updater(prev);
    // Keep at least one pane expanded so the user is never stranded.
    if (next.left && next.main && next.right) return;
    if (
      next.left === prev.left &&
      next.main === prev.main &&
      next.right === prev.right
    ) {
      return;
    }
    collapsedRef.current = next;
    setCollapsed(next);
    const width = layoutRef.current?.clientWidth ?? 0;
    if (width >= 1024) {
      setPanelWidths((w) => clampOpenWidths(w, next, width));
    }
  };

  const toggleCollapse = (panel: PanelKey) =>
    updateCollapsed((prev) => ({ ...prev, [panel]: !prev[panel] }));

  const expandPanel = (panel: PanelKey) =>
    updateCollapsed((prev) =>
      prev[panel] ? { ...prev, [panel]: false } : prev,
    );

  const startResize = (
    side: "left" | "right",
    e: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      side,
      startX: e.clientX,
      startWidth: side === "left" ? panelWidths.left : panelWidths.right,
    };
    setDragging(side);
  };

  const handleResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const containerWidth = layoutRef.current?.clientWidth ?? 0;
    const delta =
      drag.side === "left" ? e.clientX - drag.startX : drag.startX - e.clientX;
    setPanelWidths((prev) =>
      drag.side === "left"
        ? {
            ...prev,
            left: clampPanelWidth(
              drag.startWidth + delta,
              MIN_LEFT_WIDTH,
              getOtherReservedWidth("left", prev, collapsedRef.current),
              containerWidth,
            ),
          }
        : {
            ...prev,
            right: clampPanelWidth(
              drag.startWidth + delta,
              MIN_RIGHT_WIDTH,
              getOtherReservedWidth("right", prev, collapsedRef.current),
              containerWidth,
            ),
          },
    );
  };

  const stopResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleResizeKeyDown = (
    side: "left" | "right",
    e: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const containerWidth = layoutRef.current?.clientWidth ?? 0;
    const sign = (e.key === "ArrowRight" ? 1 : -1) * (side === "left" ? 1 : -1);
    const delta = sign * KEYBOARD_RESIZE_STEP;
    setPanelWidths((prev) =>
      side === "left"
        ? {
            ...prev,
            left: clampPanelWidth(
              prev.left + delta,
              MIN_LEFT_WIDTH,
              getOtherReservedWidth("left", prev, collapsedRef.current),
              containerWidth,
            ),
          }
        : {
            ...prev,
            right: clampPanelWidth(
              prev.right + delta,
              MIN_RIGHT_WIDTH,
              getOtherReservedWidth("right", prev, collapsedRef.current),
              containerWidth,
            ),
          },
    );
  };

  return {
    layoutRef,
    panelWidths,
    collapsed,
    dragging,
    toggleCollapse,
    expandPanel,
    startResize,
    handleResizeMove,
    stopResize,
    handleResizeKeyDown,
  };
}
