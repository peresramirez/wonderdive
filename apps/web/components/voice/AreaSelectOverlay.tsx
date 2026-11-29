"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SelectedArea } from "@/lib/player-store";
import type { Scene } from "@/lib/types";
import {
  findStageContainer,
  findStageSvg,
  MIN_AREA_DRAG_PX,
  resolveSceneId,
  screenRectToSvgBBox,
  svgBBoxToOverlayRect,
  type ClientPoint,
  type OverlayPixelRect,
} from "./area-select";

let lastCompletedAreaDragMs = 0;

/**
 * Allows stage click handlers (`useStagePartPicker`) to ignore the synthetic
 * browser `click` event fired right after releasing a drag rectangle.
 */
export function wasRecentAreaDrag(windowMs = 180): boolean {
  return Date.now() - lastCompletedAreaDragMs < windowMs;
}

export interface AreaSelectOverlayProps {
  currentScene: Scene | null;
  sceneIndex: number;
  selectedArea: SelectedArea | null;
  containerRect: DOMRect | null;
  onDragPauseStage: () => void;
  onSelectArea: (area: SelectedArea | null) => void;
}

interface ActiveDragSession {
  start: ClientPoint;
  current: ClientPoint;
  startedDragging: boolean;
  cancelled: boolean;
  svg: SVGSVGElement;
  containerRect: DOMRect;
}

function computeVisualDragBox(
  start: ClientPoint,
  current: ClientPoint,
  containerRect: DOMRect
): OverlayPixelRect {
  const rawLeft = Math.min(start.clientX, current.clientX);
  const rawTop = Math.min(start.clientY, current.clientY);
  const rawRight = Math.max(start.clientX, current.clientX);
  const rawBottom = Math.max(start.clientY, current.clientY);

  if (containerRect.width > 0 && containerRect.height > 0) {
    const clampedLeft = Math.max(
      containerRect.left,
      Math.min(containerRect.right, rawLeft)
    );
    const clampedTop = Math.max(
      containerRect.top,
      Math.min(containerRect.bottom, rawTop)
    );
    const clampedRight = Math.max(
      containerRect.left,
      Math.min(containerRect.right, rawRight)
    );
    const clampedBottom = Math.max(
      containerRect.top,
      Math.min(containerRect.bottom, rawBottom)
    );
    return {
      left: clampedLeft - containerRect.left,
      top: clampedTop - containerRect.top,
      width: Math.max(0, clampedRight - clampedLeft),
      height: Math.max(0, clampedBottom - clampedTop),
    };
  }

  return {
    left: rawLeft,
    top: rawTop,
    width: Math.max(0, rawRight - rawLeft),
    height: Math.max(0, rawBottom - rawTop),
  };
}

/**
 * Stage area-selection overlay rendered inside `VoiceLayer` directly over the stage:
 * - Supports mouse and touch drag over any region of the stage (even without a named part).
 * - Converts the screen drag rectangle into SVG user coordinates via `getScreenCTM()`.
 * - Pressing `Escape` cancels an active drag or clears `selectedArea`.
 */
export function AreaSelectOverlay({
  currentScene,
  sceneIndex,
  selectedArea,
  containerRect,
  onDragPauseStage,
  onSelectArea,
}: AreaSelectOverlayProps) {
  const [dragBox, setDragBox] = useState<OverlayPixelRect | null>(null);
  const [committedBox, setCommittedBox] = useState<OverlayPixelRect | null>(null);

  const sessionRef = useRef<ActiveDragSession | null>(null);
  const sceneRef = useRef<{ currentScene: Scene | null; sceneIndex: number }>({
    currentScene,
    sceneIndex,
  });
  sceneRef.current = { currentScene, sceneIndex };

  useEffect(() => {
    if (!selectedArea || typeof document === "undefined") {
      setCommittedBox(null);
      return;
    }
    const svg = findStageSvg(document);
    const container = findStageContainer(svg, document);
    const rect = containerRect ?? container?.getBoundingClientRect() ?? null;
    if (svg && rect) {
      setCommittedBox(svgBBoxToOverlayRect(svg, selectedArea.bbox, rect));
    } else {
      setCommittedBox(null);
    }
  }, [containerRect, sceneIndex, selectedArea]);

  const cancelActiveDrag = useCallback(() => {
    if (sessionRef.current) {
      sessionRef.current.cancelled = true;
      sessionRef.current = null;
    }
    setDragBox(null);
  }, []);

  const beginDragAt = useCallback((point: ClientPoint): boolean => {
    if (typeof document === "undefined") return false;
    const svg = findStageSvg(document);
    if (!svg) return false;
    const container = findStageContainer(svg, document);
    const rect = container?.getBoundingClientRect() ?? svg.getBoundingClientRect();
    sessionRef.current = {
      start: point,
      current: point,
      startedDragging: false,
      cancelled: false,
      svg,
      containerRect: rect,
    };
    return true;
  }, []);

  const updateDragTo = useCallback(
    (point: ClientPoint): boolean => {
      const session = sessionRef.current;
      if (!session || session.cancelled) return false;

      session.current = point;
      const dx = Math.abs(point.clientX - session.start.clientX);
      const dy = Math.abs(point.clientY - session.start.clientY);

      if (
        !session.startedDragging &&
        (dx >= MIN_AREA_DRAG_PX || dy >= MIN_AREA_DRAG_PX)
      ) {
        session.startedDragging = true;
        onDragPauseStage();
      }

      if (session.startedDragging) {
        setDragBox(
          computeVisualDragBox(session.start, point, session.containerRect)
        );
      }

      return session.startedDragging;
    },
    [onDragPauseStage]
  );

  const finishDragAt = useCallback(
    (point?: ClientPoint) => {
      const session = sessionRef.current;
      sessionRef.current = null;
      setDragBox(null);

      if (!session || session.cancelled || !session.startedDragging) {
        return;
      }

      const endPoint = point ?? session.current;
      const bbox = screenRectToSvgBBox(session.svg, session.start, endPoint);
      if (!bbox) return;

      lastCompletedAreaDragMs = Date.now();
      const { currentScene: sc, sceneIndex: idx } = sceneRef.current;
      const sceneId = resolveSceneId(sc, idx, session.svg);
      onSelectArea({ sceneId, bbox });
    },
    [onSelectArea]
  );

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;

    const isValidStageStartTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      if (target.closest('[data-stub="VoiceLayer"]')) return false;
      if (target.closest('[data-player-ui="true"]')) return false;
      if (target.closest("button, a, input, textarea, select")) return false;

      const svg = findStageSvg(document);
      const container = findStageContainer(svg, document);
      if (container && container.contains(target)) return true;
      if (svg && svg.contains(target)) return true;
      return false;
    };

    const onMouseDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      if (!isValidStageStartTarget(ev.target)) return;
      beginDragAt({ clientX: ev.clientX, clientY: ev.clientY });
    };

    const onMouseMove = (ev: MouseEvent) => {
      if (!sessionRef.current) return;
      const dragging = updateDragTo({
        clientX: ev.clientX,
        clientY: ev.clientY,
      });
      if (dragging) {
        ev.preventDefault();
      }
    };

    const onMouseUp = (ev: MouseEvent) => {
      if (!sessionRef.current) return;
      finishDragAt({ clientX: ev.clientX, clientY: ev.clientY });
    };

    const onTouchStart = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return;
      if (!isValidStageStartTarget(ev.target)) return;
      const touch = ev.touches[0];
      if (!touch) return;
      beginDragAt({ clientX: touch.clientX, clientY: touch.clientY });
    };

    const onTouchMove = (ev: TouchEvent) => {
      if (!sessionRef.current) return;
      const touch = ev.touches[0] ?? ev.changedTouches[0];
      if (!touch) return;
      const dragging = updateDragTo({
        clientX: touch.clientX,
        clientY: touch.clientY,
      });
      if (dragging && ev.cancelable) {
        ev.preventDefault();
      }
    };

    const onTouchEnd = (ev: TouchEvent) => {
      if (!sessionRef.current) return;
      const touch = ev.changedTouches[0];
      finishDragAt(
        touch ? { clientX: touch.clientX, clientY: touch.clientY } : undefined
      );
    };

    const onTouchCancel = () => {
      cancelActiveDrag();
    };

    const onClickCapture = (ev: MouseEvent) => {
      if (wasRecentAreaDrag()) {
        const target = ev.target as Element | null;
        if (!target?.closest('[data-stub="VoiceLayer"]')) {
          ev.stopPropagation();
          ev.preventDefault();
        }
      }
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      const hadDrag = Boolean(sessionRef.current);
      if (hadDrag) {
        cancelActiveDrag();
      }
      if (selectedArea) {
        onSelectArea(null);
      }
    };

    const onPointerMoveCapture = (ev: PointerEvent) => {
      if (sessionRef.current?.startedDragging || selectedArea) {
        const target = ev.target as Element | null;
        if (!target?.closest('[data-stub="VoiceLayer"]')) {
          ev.stopPropagation();
        }
      }
    };

    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    document.addEventListener("pointermove", onPointerMoveCapture, true);
    document.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd);
    window.addEventListener("touchcancel", onTouchCancel);
    document.addEventListener("click", onClickCapture, true);
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("pointermove", onPointerMoveCapture, true);
      document.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
      document.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [
    beginDragAt,
    cancelActiveDrag,
    finishDragAt,
    onSelectArea,
    selectedArea,
    updateDragTo,
  ]);

  if (!dragBox && !(selectedArea && committedBox)) {
    return null;
  }

  return (
    <div
      data-testid="area-select-overlay"
      aria-label="Stage area selection overlay"
      className="pointer-events-none absolute inset-0 select-none"
    >
      {dragBox && (
        <div
          data-testid="area-selection-box"
          style={{
            position: "absolute",
            left: dragBox.left,
            top: dragBox.top,
            width: dragBox.width,
            height: dragBox.height,
          }}
          className="pointer-events-none rounded-lg border-2 border-dashed border-fg-forest bg-fg-forest/15 shadow-[2px_3px_0_rgba(36,86,66,0.12)]"
        />
      )}

      {!dragBox && selectedArea && committedBox && (
        <div
          data-testid="area-selected-box"
          style={{
            position: "absolute",
            left: committedBox.left,
            top: committedBox.top,
            width: committedBox.width,
            height: committedBox.height,
          }}
          className="pointer-events-none rounded-lg border-2 border-fg-forest bg-fg-ochre/25 shadow-[2px_3px_0_rgba(36,86,66,0.12)]"
        />
      )}
    </div>
  );
}
