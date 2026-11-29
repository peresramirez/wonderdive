import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InfoCard } from "@/components/voice/InfoCard";

describe("Issue #168 · Responsive phone/tablet layout invariants", () => {
  const originalInnerWidth = window.innerWidth;

  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", {
      value: 1024,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", {
      value: originalInnerWidth,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
  });

  it("renders InfoCard as a fixed bottom sheet portaled above mobile controls on phones (< 768px) and as an anchored card on tablet/desktop (>= 768px)", () => {
    const overlaysHost = document.createElement("div");
    overlaysHost.id = "lesson-overlays";
    document.body.appendChild(overlaysHost);

    Object.defineProperty(window, "innerWidth", {
      value: 390,
      configurable: true,
      writable: true,
    });

    const { rerender, unmount } = render(
      <InfoCard
        position={{ left: 140, top: 88 }}
        selectedPart="left-ventricle"
        scene={{ dive_into: "left-ventricle" }}
        scenePart={{
          part_key: "left-ventricle",
          scene_idx: 1,
          name: "Left ventricle",
          note: "Pumps oxygenated blood into the aorta.",
          note_audio_url: null,
          has_explainer: true,
        }}
        partBadgeLabel="D2"
        showTypingField={true}
        audience="teen"
        partExplainerEnabled={true}
        researchEnabled={true}
        lessonSources={[
          {
            title: "How the Heart Works — NHLBI",
            url: "https://www.nhlbi.nih.gov/health/heart",
          },
        ]}
        onSubmitTypedQuestion={vi.fn()}
        onDiveIn={vi.fn()}
        onCreateDiveIn={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const phoneCard = screen.getByTestId("info-card");
    expect(phoneCard).toHaveAttribute("data-layout", "bottom-sheet");
    expect(overlaysHost.contains(phoneCard)).toBe(true);
    expect(phoneCard.style.position).toBe("fixed");
    expect(phoneCard.style.bottom).toBe("0px");
    expect(phoneCard.style.left).toBe("0px");
    expect(phoneCard.style.right).toBe("0px");
    expect(phoneCard.style.zIndex).toBe("50");

    // Resize to tablet width (768px) -> switches back to cursor/badge anchored card
    act(() => {
      Object.defineProperty(window, "innerWidth", {
        value: 768,
        configurable: true,
        writable: true,
      });
      fireEvent(window, new Event("resize"));
    });

    rerender(
      <InfoCard
        position={{ left: 140, top: 88 }}
        selectedPart="left-ventricle"
        scene={{ dive_into: "left-ventricle" }}
        scenePart={{
          part_key: "left-ventricle",
          scene_idx: 1,
          name: "Left ventricle",
          note: "Pumps oxygenated blood into the aorta.",
          note_audio_url: null,
          has_explainer: true,
        }}
        partBadgeLabel="D2"
        showTypingField={true}
        audience="teen"
        partExplainerEnabled={true}
        researchEnabled={true}
        onSubmitTypedQuestion={vi.fn()}
        onDiveIn={vi.fn()}
        onCreateDiveIn={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const tabletCard = screen.getByTestId("info-card");
    expect(tabletCard).toHaveAttribute("data-layout", "anchored");
    expect(overlaysHost.contains(tabletCard)).toBe(false);
    expect(tabletCard.style.position).toBe("absolute");
    expect(tabletCard.style.left).toBe("140px");
    expect(tabletCard.style.top).toBe("88px");

    unmount();
    overlaysHost.remove();
  });
});
