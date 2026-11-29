import fs from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlaySharedLesson } from "@/app/play/[slug]/PlaySharedLesson";
import { CreatePanel } from "@/components/create/CreatePanel";
import { ThemeScope } from "@/components/create/ThemeScope";
import { DashboardView } from "@/components/dashboard";
import { clearJoinedSessions } from "@/components/leaderboard/session";
import { resetFlagsCache } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";

let mockedPathname = "/";
const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
  }),
  usePathname: () => mockedPathname,
}));

describe("Field Guide brand & dark theatre scope (#44, #66)", () => {
  beforeEach(() => {
    mockedPathname = "/";
    pushMock.mockReset();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    window.localStorage.clear();
    clearJoinedSessions();
    resetFlagsCache();
    usePlayerStore.getState().reset("heart");
  });

  it("defines Field Guide tokens, .theatre dark game tokens, --fg-focus, and prefers-reduced-motion in globals.css", () => {
    const cssPath = path.resolve(process.cwd(), "app/globals.css");
    const css = fs.readFileSync(cssPath, "utf8");

    expect(css).toContain("--fg-paper: #f7f1df;");
    expect(css).toContain("--fg-sheet: #fffdf4;");
    expect(css).toContain("--fg-ink: #23362d;");
    expect(css).toContain("--fg-muted: #576457;");
    expect(css).toContain("--fg-forest: #245642;");
    expect(css).toContain("--fg-ochre: #e8bb60;");
    expect(css).toContain("--fg-russet: #a43e2f;");
    expect(css).toContain("--fg-line: #bdb9a5;");
    expect(css).toContain("--fg-focus: #245642;");
    expect(css).toContain(".theatre");
    expect(css).toContain("--stage-bg: #0e0e0d;");
    expect(css).toContain("--hud-gold: #ffcf22;");
    expect(css).toContain("outline: 3px solid var(--fg-focus);");
    expect(css).toContain("prefers-reduced-motion: reduce");
  });

  it("scopes /, /dashboard, and /play/* to field-guide and /lesson/* to dark .theatre via ThemeScope", () => {
    mockedPathname = "/";
    const { rerender, getByText } = render(
      <ThemeScope>
        <span>Surface child</span>
      </ThemeScope>
    );

    const wrapper = getByText("Surface child").parentElement;
    expect(wrapper).toHaveClass("field-guide");
    expect(wrapper).not.toHaveClass("theatre");
    expect(wrapper).toHaveAttribute("data-theme-scope", "field-guide");

    mockedPathname = "/dashboard";
    rerender(
      <ThemeScope>
        <span>Surface child</span>
      </ThemeScope>
    );
    expect(wrapper).toHaveClass("field-guide");
    expect(wrapper).not.toHaveClass("theatre");

    mockedPathname = "/play/heart-demo";
    rerender(
      <ThemeScope>
        <span>Surface child</span>
      </ThemeScope>
    );
    expect(wrapper).toHaveClass("field-guide");
    expect(wrapper).not.toHaveClass("theatre");

    mockedPathname = "/lesson/heart";
    rerender(
      <ThemeScope>
        <span>Surface child</span>
      </ThemeScope>
    );
    expect(wrapper).toHaveClass("theatre");
    expect(wrapper).not.toHaveClass("field-guide");
    expect(wrapper).toHaveAttribute("data-theme-scope", "theatre");
  });

  it("renders Field Guide inline leaf mark, Georgia question heading, ochre active segmented controls, forest 'Create video' CTA, and explorer illustration on dashboard", async () => {
    const { container } = render(<DashboardView />);

    expect(screen.getByTestId("field-guide-dashboard")).toHaveClass(
      "field-guide"
    );

    const leafSvg = container.querySelector('svg[data-testid="leaf-mark"]');
    expect(leafSvg).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("composer-settings-trigger"));
    const teenBtn = screen.getByRole("button", { name: "Teen" });
    expect(teenBtn).toHaveClass("bg-fg-ochre", "text-fg-forest");

    const submitBtn = screen.getByRole("button", { name: /^create video$/i });
    expect(submitBtn).toHaveClass("fg-btn-primary");

    await waitFor(() => {
      const explorerImg = container.querySelector(
        'img[src="/landing/explorer-cutout.webp"]'
      );
      expect(explorerImg).toBeInTheDocument();
    });
  });

  it("preserves standalone CreatePanel Georgia headline and ochre highlight", () => {
    render(<CreatePanel />);

    const heading = screen.getByRole("heading", {
      level: 1,
      name: /learning doesn't have to be boring/i,
    });
    expect(heading).toHaveClass("font-heading");

    const highlight = screen.getByText("boring.");
    expect(highlight).toHaveClass("bg-fg-ochre", "text-fg-forest");
  });

  it("renders /play/[slug] join page in Field Guide and switches to dark .theatre upon entering the lesson", async () => {
    const { container } = render(<PlaySharedLesson slug="heart-demo" />);

    const joinScope = container.querySelector(
      '[data-theme-scope="field-guide"]'
    );
    expect(joinScope).toBeInTheDocument();
    expect(joinScope).toHaveClass("field-guide");
    expect(container.querySelector(".theatre")).toBeNull();
    expect(
      container.querySelector('img[src="/brand/leaf.svg"]')
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/your nickname/i), {
      target: { value: "FieldExplorer" },
    });
    fireEvent.click(screen.getByRole("button", { name: /enter match/i }));

    await waitFor(() => {
      const theatreScope = container.querySelector(
        '[data-theme-scope="theatre"]'
      );
      expect(theatreScope).toBeInTheDocument();
      expect(theatreScope).toHaveClass("theatre");
      expect(
        container.querySelector('[data-stub="Player"]')
      ).toBeInTheDocument();
    });
  });
});
