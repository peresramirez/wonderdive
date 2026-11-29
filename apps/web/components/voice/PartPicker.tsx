"use client";

import { useEffect } from "react";
import type { ScenePart } from "@/lib/types";
import type { ClientPoint } from "./area-select";
import { wasRecentAreaDrag } from "./AreaSelectOverlay";

export const FALLBACK_HEART_PARTS: ScenePart[] = [
  {
    part_key: "left-ventricle",
    scene_idx: 1,
    name: "Left ventricle",
    note: "Thickest chamber that pumps oxygen-rich blood out to the whole body.",
    note_audio_url: "/fixtures/heart/parts/2-left-ventricle.mp3",
    has_explainer: false,
  },
  {
    part_key: "tricuspid-valve",
    scene_idx: 1,
    name: "Tricuspid valve",
    note: "Controls blood flow from the right atrium into the right ventricle.",
    note_audio_url: "/fixtures/heart/parts/2-tricuspid-valve.mp3",
    has_explainer: false,
  },
  {
    part_key: "myocardium",
    scene_idx: 2,
    name: "Myocardium",
    note: "Thick middle layer of cardiac muscle tissue that contracts to pump blood.",
    note_audio_url: "/fixtures/heart/parts/3-myocardium.mp3",
    has_explainer: false,
  },
  {
    part_key: "heart",
    scene_idx: 0,
    name: "Heart",
    note: "Muscular pump that pushes blood throughout the entire body.",
    note_audio_url: "/fixtures/heart/parts/1-heart.mp3",
    has_explainer: false,
  },
];

/**
 * Listen in capture phase for clicks on any named vector part (`svg [data-label]` /
 * `svg [data-part]`) OR any `D1`/`D2` dive badge (`[data-testid="dive-badges-layer"] button[data-part-key]`)
 * rendered on the theatre stage (#95):
 * - Pointer clicks pass `{ clientX, clientY }` so `InfoCard` opens right beside the cursor.
 * - Keyboard Enter/Space activations (`detail === 0` with `0,0` coords) pass `null` so
 *   `InfoCard` anchors directly to the part's D1/D2 badge.
 */
export function useStagePartPicker(
  selectedPart: string | null,
  onSelectPart: (partKey: string | null) => void,
  onPartClicked?: (partKey: string, clickPoint: ClientPoint | null) => void
): void {
  useEffect(() => {
    if (typeof document === "undefined") return;

    const handleStageClick = (event: MouseEvent) => {
      if (wasRecentAreaDrag()) return;
      const target = event.target as Element | null;
      if (!target || typeof target.closest !== "function") return;
      if (target.closest('[data-stub="VoiceLayer"]')) return;

      const badgeEl = target.closest(
        '[data-testid="dive-badges-layer"] button[data-part-key]'
      );
      const partEl = badgeEl
        ? null
        : target.closest("svg [data-label], svg [data-part]");

      const rawKey = badgeEl
        ? badgeEl.getAttribute("data-part-key")
        : partEl?.getAttribute("data-label") ||
          partEl?.getAttribute("data-part");

      const trimmed = rawKey?.trim();
      if (!trimmed) return;

      const hasPointerCoords =
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY) &&
        (event.clientX !== 0 || event.clientY !== 0);
      const isKeyboardActivation = event.detail === 0 && !hasPointerCoords;
      const clickPoint: ClientPoint | null =
        !isKeyboardActivation && hasPointerCoords
          ? { clientX: event.clientX, clientY: event.clientY }
          : null;

      if (onPartClicked) {
        onPartClicked(trimmed, clickPoint);
      } else {
        onSelectPart(trimmed);
      }
    };

    document.addEventListener("click", handleStageClick, true);
    return () => {
      document.removeEventListener("click", handleStageClick, true);
    };
  }, [onPartClicked, onSelectPart]);

  // Mirror `data-voice-selected` onto stage SVG part groups for visual inspection
  useEffect(() => {
    if (typeof document === "undefined") return;
    const nodes = document.querySelectorAll(
      "svg [data-label], svg [data-part]"
    );
    nodes.forEach((node) => {
      if (node.closest('[data-stub="VoiceLayer"]')) return;
      const key =
        node.getAttribute("data-label") || node.getAttribute("data-part");
      if (selectedPart && key === selectedPart) {
        node.setAttribute("data-voice-selected", "true");
      } else {
        node.removeAttribute("data-voice-selected");
      }
    });
  }, [selectedPart]);
}
