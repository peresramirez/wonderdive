import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPage from "@/app/dashboard/page";
import {
  DashboardView,
  LessonPlateCard,
  mapLessonRowToItem,
} from "@/components/dashboard";
import {
  buildSafeLessonHref,
  buildSafePlayHref,
  normalizeSafeShareSlug,
} from "@/components/dashboard/LessonPlateCard";
import * as authModule from "@/lib/auth";
import { resetFlagsCache } from "@/lib/flags";
import * as supabaseModule from "@/lib/supabase";

const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
  }),
  usePathname: () => "/dashboard",
}));

describe("Field Guide Dashboard (#66)", () => {
  beforeEach(() => {
    pushMock.mockReset();
    resetFlagsCache();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/dashboard");
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetFlagsCache();
  });

  it("renders the matching Landing header/nav, Field Guide composer, explorer empty state, and cached heart example plate", async () => {
    const { container } = render(<DashboardView />);

    expect(screen.getByTestId("field-guide-dashboard")).toBeInTheDocument();

    // Matching Landing header navigation
    const homeLink = screen.getByRole("link", { name: /wonderdive home/i });
    expect(homeLink).toHaveAttribute("href", "/");
    const mainNav = screen.getByRole("navigation", { name: "Main" });
    expect(
      within(mainNav).getByRole("link", { name: "How it works" })
    ).toHaveAttribute("href", "/#how");
    expect(
      within(mainNav).getByRole("link", { name: "Play together" })
    ).toHaveAttribute("href", "/#together");
    const dashboardLink = within(mainNav).getByRole("link", {
      name: "Dashboard",
    });
    expect(dashboardLink).toHaveAttribute("href", "/dashboard");
    expect(dashboardLink).toHaveAttribute("aria-current", "page");

    // Empty state with Explorer illustration in My lessons
    await waitFor(() => {
      expect(screen.getByTestId("my-lessons-empty")).toBeInTheDocument();
    });
    expect(
      container.querySelector('img[src="/landing/explorer-cutout.webp"]')
    ).toBeInTheDocument();

    // Cached demo shelf displays the 3 featured showcase Field Guide demo cards (Solar System, Dinosaurs, Heart)
    const demoShelf = screen.getByTestId("dashboard-demo-shelf");
    expect(demoShelf).toHaveTextContent(/cached demos/i);

    const solarDemo = within(demoShelf).getByTestId("demo-card-solar-system");
    expect(solarDemo).toHaveTextContent(/voyage across the solar system/i);
    expect(solarDemo).toHaveTextContent(/3m 16s/i);
    expect(solarDemo).toHaveTextContent(/5 dive-ins/i);
    expect(solarDemo).toHaveTextContent(/8 chapters/i);
    expect(
      within(solarDemo).getByRole("link", { name: /open demo/i })
    ).toHaveAttribute("href", "/lesson/demo-solar-system");
    expect(
      within(solarDemo).getByRole("link", { name: /\/play\/solar-system-demo/i })
    ).toHaveAttribute("href", "/play/solar-system-demo");

    const dinoDemo = within(demoShelf).getByTestId("demo-card-dinosaurs");
    expect(dinoDemo).toHaveTextContent(/age of dinosaurs: anatomy to extinction/i);
    expect(dinoDemo).toHaveTextContent(/3m 36s/i);
    expect(dinoDemo).toHaveTextContent(/5 dive-ins/i);
    expect(dinoDemo).toHaveTextContent(/8 chapters/i);
    expect(
      within(dinoDemo).getByRole("link", { name: /open demo/i })
    ).toHaveAttribute("href", "/lesson/demo-dinosaurs");

    const heartDemo = within(demoShelf).getByTestId("demo-card-heart");
    expect(heartDemo).toHaveTextContent(/journey into a heartbeat/i);
    expect(heartDemo).toHaveTextContent(/3m 09s/i);
    expect(heartDemo).toHaveTextContent(/5 dive-ins/i);
    expect(heartDemo).toHaveTextContent(/8 chapters/i);
    expect(
      within(heartDemo).getByRole("link", { name: /open demo/i })
    ).toHaveAttribute("href", "/lesson/demo-heart");
    expect(
      within(heartDemo).getByRole("link", { name: /\/play\/heart-demo/i })
    ).toHaveAttribute("href", "/play/heart-demo");
  });

  it("prefills topic, audience, style, and language from /dashboard searchParams", async () => {
    const ui = await DashboardPage({
      searchParams: Promise.resolve({
        topic: "How do arches carry weight?",
        audience: "adult",
        style: "photo",
        language: "de",
      }),
    });

    render(ui);

    expect(screen.getByLabelText(/what do you want to learn/i)).toHaveValue(
      "How do arches carry weight?"
    );
    expect(screen.getByTestId("composer-language-trigger")).toHaveTextContent(
      "DE"
    );

    fireEvent.click(screen.getByTestId("composer-settings-trigger"));
    expect(screen.getByRole("button", { name: "Adult" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(
      screen.getByRole("button", { name: "Photo reveal" })
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("loads the signed-in user's lessons from Supabase as Field Guide plates with chapters, statuses, and share links", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://demo.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-key-test");

    vi.spyOn(authModule, "ensureSession").mockResolvedValue({
      access_token: "token-user-123",
      user: { id: "user-123" },
    } as unknown as Awaited<ReturnType<typeof authModule.ensureSession>>);

    const limitMock = vi.fn().mockResolvedValue({
      data: [
        {
          id: "lesson-bridges-1",
          title: "How Roman Arches Carry Weight",
          prompt: "How do Roman arches carry weight?",
          audience: "teen",
          style: "cutout",
          language: "en",
          status: "ready",
          visibility: "unlisted",
          share_slug: "roman-arches",
          created_at: "2026-11-28T19:00:00Z",
          scenes: [
            { idx: 1, title: "Keystone compression" },
            { idx: 0, title: "Arch geometry overview" },
          ],
        },
        {
          id: "lesson-guitar-2",
          title: "Why a Shorter String Sounds Higher",
          prompt: "Why does a shorter string sound higher?",
          audience: "adult",
          style: "photo",
          language: "es",
          status: "building",
          visibility: "private",
          share_slug: null,
          created_at: "2026-11-28T20:00:00Z",
          scenes: [{ idx: 0, title: "Vibrating string length" }],
        },
      ],
      error: null,
    });
    const orderMock = vi.fn(() => ({ limit: limitMock }));
    const eqMock = vi.fn(() => ({ order: orderMock }));
    const selectMock = vi.fn(() => ({ eq: eqMock }));
    const fromMock = vi.fn(() => ({ select: selectMock }));

    vi.spyOn(supabaseModule, "getSupabaseBrowserClient").mockReturnValue({
      from: fromMock,
    } as unknown as ReturnType<
      typeof supabaseModule.getSupabaseBrowserClient
    >);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: "1.0.0",
            flags: {
              FLAG_UPLOADS: true,
              FLAG_UPLOAD_AUDIO: true,
              FLAG_PHOTO_REVEAL: true,
              FLAG_OMNI_CLIPS: false,
              FLAG_SHARE: true,
            },
            configured: {
              f13: true,
              gemini: true,
              gradium: true,
              tavily: true,
              supabase: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/v1/me/points")) {
        return new Response(
          JSON.stringify({ total: 40, streak: 3, recent: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    render(<DashboardView />);

    await waitFor(() => {
      expect(screen.getAllByTestId("lesson-plate")).toHaveLength(2);
    });

    expect(fromMock).toHaveBeenCalledWith("lessons");
    expect(eqMock).toHaveBeenCalledWith("owner_id", "user-123");

    const plates = screen.getAllByTestId("lesson-plate");
    // Ready plate shows sorted chapters + share link + Open lesson
    expect(plates[0]).toHaveTextContent("How Roman Arches Carry Weight");
    expect(plates[0]).toHaveTextContent("2 chapters");
    expect(plates[0]).toHaveTextContent("Ready");
    expect(plates[0]).toHaveTextContent("Arch geometry overview");
    expect(plates[0]).toHaveTextContent("/play/roman-arches");

    // Building plate shows Building… + Watch progress
    expect(plates[1]).toHaveTextContent("Why a Shorter String Sounds Higher");
    expect(plates[1]).toHaveTextContent("1 chapter");
    expect(plates[1]).toHaveTextContent("Building…");
    expect(plates[1]).toHaveTextContent("Watch progress");

    // XP and streak summary displayed
    expect(screen.getByText("40 XP")).toBeInTheDocument();
    expect(screen.getByText("3 streak")).toBeInTheDocument();

    // Empty state is hidden when user has lessons
    expect(screen.queryByTestId("my-lessons-empty")).not.toBeInTheDocument();
  });

  it("maps raw Supabase rows safely and sorts chapters by scene idx", () => {
    const item = mapLessonRowToItem({
      id: "abc",
      title: "",
      prompt: "How volcanoes erupt",
      audience: "kid",
      style: "cutout",
      language: "FR",
      status: "ready",
      visibility: "private",
      share_slug: null,
      scenes: [
        { idx: 2, title: "Lava flow" },
        { idx: 0, title: "Magma chamber" },
        { idx: 1, title: "Pressure vent" },
      ],
    });

    expect(item.title).toBe("How volcanoes erupt");
    expect(item.language).toBe("fr");
    expect(item.chapters.map((c) => c.title)).toEqual([
      "Magma chamber",
      "Pressure vent",
      "Lava flow",
    ]);
  });

  it("records a newly created fixture lesson and navigates into the Field Guide lesson stage", async () => {
    render(<DashboardView />);

    const textarea = screen.getByLabelText(/what do you want to learn/i);
    fireEvent.change(textarea, {
      target: { value: "How do bike gears work?" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^create video$/i }));

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/lesson/heart");
    });

    const saved = JSON.parse(
      window.localStorage.getItem("wonderdive:dashboard:fixture-lessons") ||
        "[]"
    );
    expect(saved).toHaveLength(1);
    expect(saved[0].title).toBe("How do bike gears work?");
  });

  it("renders untrusted lesson text as escaped React children and validates /lesson/<id> and /play/<slug> hrefs (#87)", () => {
    expect(buildSafeLessonHref("heart-123_ok")).toBe("/lesson/heart-123_ok");
    expect(buildSafeLessonHref("javascript:alert(1)")).toBeNull();
    expect(buildSafeLessonHref("../admin")).toBeNull();
    expect(buildSafeLessonHref("<script>alert(1)</script>")).toBeNull();

    expect(normalizeSafeShareSlug("roman-arches_2")).toBe("roman-arches_2");
    expect(normalizeSafeShareSlug("//evil.example/phish")).toBeNull();
    expect(normalizeSafeShareSlug("<img src=x onerror=alert(1)>")).toBeNull();
    expect(buildSafePlayHref("roman-arches_2")).toBe("/play/roman-arches_2");
    expect(buildSafePlayHref("javascript:alert(1)")).toBeNull();

    const { container, rerender } = render(
      <LessonPlateCard
        plateNumber={1}
        canShare={true}
        lesson={{
          id: "javascript:alert(1)",
          title: '<img src="x" onerror="alert(1)">Title',
          prompt: "Untrusted prompt",
          audience: "teen",
          style: "cutout",
          language: "en",
          status: "ready",
          visibility: "unlisted",
          shareSlug: '<script>alert("xss")</script>',
          chapters: [{ idx: 0, title: "<b>Escaped chapter</b>" }],
          createdAt: "2026-11-28T20:00:00Z",
        }}
      />
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(screen.getByText('<img src="x" onerror="alert(1)">Title')).toBeInTheDocument();
    expect(screen.getByText("<b>Escaped chapter</b>")).toBeInTheDocument();

    rerender(
      <LessonPlateCard
        plateNumber={2}
        canShare={true}
        lesson={{
          id: "lesson_42",
          title: "Safe Lesson",
          prompt: "Safe prompt",
          audience: "teen",
          style: "cutout",
          language: "en",
          status: "ready",
          visibility: "public",
          shareSlug: "safe-share_42",
          chapters: [{ idx: 0, title: "Intro" }],
          createdAt: "2026-11-28T20:00:00Z",
        }}
      />
    );

    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute("href", "/lesson/lesson_42");
    expect(links[1]).toHaveAttribute("href", "/play/safe-share_42");
    expect(links[1]).not.toHaveAttribute("title");
  });
});
