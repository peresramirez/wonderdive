"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

export interface ThemeScopeProps {
  children: ReactNode;
}

/**
 * Applies the dark `.theatre` scope automatically on `/lesson/*` routes while
 * keeping the Field Guide paper identity everywhere outside the lesson.
 */
export function ThemeScope({ children }: ThemeScopeProps) {
  const pathname = usePathname() ?? "";
  const isLessonTheatre =
    pathname === "/lesson" || pathname.startsWith("/lesson/");

  return (
    <div
      data-theme-scope={isLessonTheatre ? "theatre" : "field-guide"}
      className={
        isLessonTheatre
          ? "theatre min-h-screen selection:bg-hud-gold selection:text-ink-paper"
          : "field-guide min-h-screen"
      }
    >
      {children}
    </div>
  );
}

export default ThemeScope;
