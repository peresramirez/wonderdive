"use client";

import type { CSSProperties, KeyboardEvent, MouseEvent } from "react";
import { ARTWORKS, type F13ArtworkSpec } from "./generated-assets";
import { isEditableEventTarget } from "./keyboard-guard";

export interface F13ArtworkProps {
  name: F13ArtworkSpec["asset"];
  highlightedPart?: string;
  faintClassName?: string;
  interactiveParts?: Record<string, string>;
  onSelectPart?: (partKey: string, trigger: HTMLElement | SVGElement) => void;
  svgLabel?: string;
  className?: string;
}

export function F13Artwork({
  name,
  highlightedPart = "",
  faintClassName = "",
  interactiveParts,
  onSelectPart,
  svgLabel,
  className,
}: F13ArtworkProps) {
  const spec = ARTWORKS[name];
  const isInteractive = Boolean(interactiveParts && onSelectPart);

  // When a part appears in multiple SVG groups (e.g. L4/L5 arch + body),
  // expose keyboard focus on the last (primary) group per part key, matching prototype explore.js.
  const primaryIndexByPart = new Map<string, number>();
  if (isInteractive && interactiveParts) {
    spec.groups.forEach((g, idx) => {
      if (g.part && interactiveParts[g.part]) {
        primaryIndexByPart.set(g.part, idx);
      }
    });
  }

  function handleGroupClick(
    event: MouseEvent<SVGGElement>,
    partKey: string | undefined
  ) {
    if (!isInteractive || !partKey || !interactiveParts?.[partKey]) return;
    onSelectPart?.(partKey, event.currentTarget);
  }

  function handleGroupKeyDown(
    event: KeyboardEvent<SVGGElement>,
    partKey: string | undefined
  ) {
    if (isEditableEventTarget(event.target)) return;
    if (!isInteractive || !partKey || !interactiveParts?.[partKey]) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelectPart?.(partKey, event.currentTarget);
    }
  }

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={spec.viewBox}
      aria-hidden={isInteractive ? undefined : true}
      role={isInteractive ? "group" : undefined}
      aria-label={isInteractive ? svgLabel ?? "Interactive diagram" : undefined}
      focusable="false"
      data-origin="F13 Espresso"
      data-asset={spec.asset}
      className={className}
    >
      {spec.groups.map((group, groupIdx) => {
        const part = group.part;
        const isFaint = Boolean(
          highlightedPart && part && part !== highlightedPart
        );
        const isPrimaryInteractive =
          isInteractive &&
          Boolean(part && primaryIndexByPart.get(part) === groupIdx);
        const partLabel = part && interactiveParts ? interactiveParts[part] : undefined;

        return (
          <g
            key={`${spec.asset}-g-${groupIdx}`}
            data-part={part}
            className={isFaint && faintClassName ? faintClassName : undefined}
            role={isPrimaryInteractive ? "button" : undefined}
            tabIndex={isPrimaryInteractive ? 0 : undefined}
            aria-label={
              isPrimaryInteractive && partLabel
                ? `Explore ${partLabel}`
                : undefined
            }
            aria-haspopup={isPrimaryInteractive ? "dialog" : undefined}
            onClick={
              isInteractive && part && partLabel
                ? (e) => handleGroupClick(e, part)
                : undefined
            }
            onKeyDown={
              isPrimaryInteractive
                ? (e) => handleGroupKeyDown(e, part)
                : undefined
            }
          >
            {group.paths.map((p, pathIdx) => (
              <path
                key={`${spec.asset}-p-${groupIdx}-${pathIdx}`}
                d={p.d}
                fill={p.fill}
                stroke={p.stroke}
                strokeWidth={p.strokeWidth}
                fillRule={p.fillRule}
                opacity={p.opacity}
                style={{ "--delay": `${p.delayMs}ms` } as CSSProperties}
              />
            ))}
          </g>
        );
      })}
    </svg>
  );
}
