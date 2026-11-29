import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPage from "@/app/dashboard/page";
import HomePage from "@/app/page";
import { CreatePanel } from "@/components/create/CreatePanel";
import { GUIDE_DATA } from "@/components/landing/generated-assets";
import {
  ALL_DEMO_LESSONS,
  buildDashboardHref,
  DEMO_LESSONS,
  DEMO_VIDEO_EMBED_URL,
  DEMO_VIDEO_PAGE_URL,
  DEMO_VIDEO_TITLE,
  extractMatchSlug,
  isEditableEventTarget,
  LandingPage,
} from "@/components/landing";
import { Player } from "@/components/player/Player";
import { ListeningIndicator } from "@/components/shell/ListeningIndicator";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";

const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
  }),
  usePathname: () => "/",
}));

function mockMatchMedia(reducedMotion: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches:
        query.includes("prefers-reduced-motion: reduce")
          ? reducedMotion
          : query.includes("prefers-reduced-motion: no-preference")
            ? !reducedMotion
            : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe("Field Guide Landing Page & Dashboard Wiring (#65, #161)", () => {
  beforeEach(() => {
    pushMock.mockReset();
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    window.history.replaceState({}, "", "/");
    mockMatchMedia(false);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 404 })
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
  });

  it("renders Field Guide landing at / with the 3 showcase demos (Solar System, Dinosaurs, Heart v2) and real fixture titles, durations, and dive-in counts (#161)", () => {
    const { container } = render(<HomePage />);

    expect(screen.getByTestId("field-guide-landing")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: /learning doesn’t have to be boring/i,
      })
    ).toBeInTheDocument();

    // Explorer self-drawing button uses local /landing/explorer-cutout.webp
    const explorerImg = container.querySelector(
      'img[src="/landing/explorer-cutout.webp"]'
    );
    expect(explorerImg).toBeInTheDocument();

    // All voice clips resolve under /landing/voice/
    for (const clip of Object.values(GUIDE_DATA.clips)) {
      expect(clip.src.startsWith("/landing/voice/")).toBe(true);
    }

    // Watch demo shelf renders the 3 showcase demo cards from #155
    expect(DEMO_LESSONS).toHaveLength(3);
    expect(ALL_DEMO_LESSONS).toHaveLength(5);

    const demoShelf = screen.getByTestId("landing-demo-shelf");
    expect(demoShelf).toHaveTextContent(/watch demo/i);

    const solarCard = within(demoShelf).getByTestId("demo-card-solar-system");
    expect(solarCard).toHaveAttribute("href", "/lesson/demo-solar-system");
    expect(solarCard).toHaveTextContent(/voyage across the solar system/i);
    expect(solarCard).toHaveTextContent(/3m 16s/i);
    expect(solarCard).toHaveTextContent(/5 dive-ins/i);

    const dinoCard = within(demoShelf).getByTestId("demo-card-dinosaurs");
    expect(dinoCard).toHaveAttribute("href", "/lesson/demo-dinosaurs");
    expect(dinoCard).toHaveTextContent(
      /age of dinosaurs: anatomy to extinction/i
    );
    expect(dinoCard).toHaveTextContent(/3m 36s/i);
    expect(dinoCard).toHaveTextContent(/5 dive-ins/i);

    const heartCard = within(demoShelf).getByTestId("demo-card-heart");
    expect(heartCard).toHaveAttribute("href", "/lesson/demo-heart");
    expect(heartCard).toHaveTextContent(/journey into a heartbeat/i);
    expect(heartCard).toHaveTextContent(/3m 09s/i);
    expect(heartCard).toHaveTextContent(/5 dive-ins/i);

    // Legacy cards are kept behind the "More demos" modal, not in the top 3 shelf
    expect(
      within(demoShelf).queryByTestId("demo-card-volcano")
    ).not.toBeInTheDocument();
    expect(
      within(demoShelf).queryByTestId("demo-card-photosynthesis")
    ).not.toBeInTheDocument();
    expect(
      within(demoShelf).getByRole("button", { name: /more demos/i })
    ).toBeInTheDocument();

    // How Wonderdive works + Play together sections exist
    expect(
      screen.getByRole("heading", { level: 2, name: /how wonderdive works/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: /one lesson\.\s*a friendly challenge/i,
      })
    ).toBeInTheDocument();
  });

  it("opens keyboard-accessible 'More demos' modal listing all 5 demos (including Volcano and Photosynthesis) with play links, focus trap, and Esc close (#161)", async () => {
    render(<LandingPage />);

    const moreBtn = screen.getByTestId("more-demos-button");
    expect(moreBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(moreBtn);
    expect(moreBtn).toHaveAttribute("aria-expanded", "true");

    const modal = await screen.findByTestId("more-demos-modal");
    expect(modal).toHaveAttribute("role", "dialog");
    expect(modal).toHaveAttribute("aria-modal", "true");

    const expectedSpecs = [
      {
        demo: "solar-system",
        title: /voyage across the solar system/i,
        length: "3m 16s",
        dives: "5 dive-ins",
        chapters: "8 chapters",
        href: "/lesson/demo-solar-system",
        playHref: "/play/solar-system-demo",
      },
      {
        demo: "dinosaurs",
        title: /age of dinosaurs: anatomy to extinction/i,
        length: "3m 36s",
        dives: "5 dive-ins",
        chapters: "8 chapters",
        href: "/lesson/demo-dinosaurs",
        playHref: "/play/dinosaurs-demo",
      },
      {
        demo: "heart",
        title: /journey into a heartbeat/i,
        length: "3m 09s",
        dives: "5 dive-ins",
        chapters: "8 chapters",
        href: "/lesson/demo-heart",
        playHref: "/play/heart-demo",
      },
      {
        demo: "volcano",
        title: /inside an erupting volcano/i,
        length: "2m 48s",
        dives: "4 dive-ins",
        chapters: "6 chapters",
        href: "/lesson/demo-volcano",
        playHref: "/play/volcano-demo",
      },
      {
        demo: "photosynthesis",
        title: /sunlight into sugar: photosynthesis/i,
        length: "2m 50s",
        dives: "4 dive-ins",
        chapters: "6 chapters",
        href: "/lesson/demo-photosynthesis",
        playHref: "/play/photosynthesis-demo",
      },
    ];

    for (const spec of expectedSpecs) {
      const row = within(modal).getByTestId(`more-demo-item-${spec.demo}`);
      expect(row).toHaveTextContent(spec.title);
      expect(row).toHaveTextContent(spec.length);
      expect(row).toHaveTextContent(spec.dives);
      expect(row).toHaveTextContent(spec.chapters);
      expect(
        within(row).getByTestId(`more-demo-watch-${spec.demo}`)
      ).toHaveAttribute("href", spec.href);
      expect(
        within(row).getByTestId(`more-demo-match-${spec.demo}`)
      ).toHaveAttribute("href", spec.playHref);
    }

    // Tab focus trap wraps from last focusable link back to Close button
    const closeBtn = within(modal).getByRole("button", {
      name: /close more demos/i,
    });
    const lastMatchLink = within(modal).getByTestId(
      "more-demo-match-photosynthesis"
    );
    lastMatchLink.focus();
    fireEvent.keyDown(modal, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(modal, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastMatchLink);

    // Pressing Escape closes the modal and restores focus to the trigger button
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("more-demos-modal")).not.toBeInTheDocument();
    expect(moreBtn).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => {
      expect(document.activeElement).toBe(moreBtn);
    });
  });

  it("opens lazy-loaded 16:9 Vimeo modal from '▶ Watch the 2-min demo' with ?dnt=1, title, focus trap, and Esc close (#171)", async () => {
    render(<LandingPage />);

    const watchBtn = screen.getByRole("button", {
      name: /watch the 2-min demo/i,
    });
    expect(watchBtn).toHaveTextContent(/▶\s*Watch the 2-min demo/i);
    expect(watchBtn).toHaveAttribute("aria-expanded", "false");

    // Lazy-loaded: iframe is not mounted in DOM until opened
    expect(screen.queryByTestId("demo-video-iframe")).not.toBeInTheDocument();

    fireEvent.click(watchBtn);
    expect(watchBtn).toHaveAttribute("aria-expanded", "true");

    const modal = await screen.findByTestId("demo-video-modal");
    expect(modal).toHaveAttribute("role", "dialog");
    expect(modal).toHaveAttribute("aria-modal", "true");

    const iframe = within(modal).getByTestId("demo-video-iframe");
    expect(iframe).toHaveAttribute(
      "src",
      "https://player.vimeo.com/video/1250995306?dnt=1"
    );
    expect(DEMO_VIDEO_EMBED_URL).toBe(
      "https://player.vimeo.com/video/1250995306?dnt=1"
    );
    expect(iframe).toHaveAttribute("title", DEMO_VIDEO_TITLE);
    expect(iframe).toHaveAttribute("loading", "lazy");

    const vimeoLink = within(modal).getByTestId("demo-video-vimeo-link");
    expect(vimeoLink).toHaveAttribute("href", DEMO_VIDEO_PAGE_URL);
    expect(DEMO_VIDEO_PAGE_URL).toBe("https://vimeo.com/1250995306");

    // Focus trap wraps Tab from last link to Close button and Shift+Tab back
    const closeBtn = within(modal).getByTestId("demo-video-close");
    vimeoLink.focus();
    fireEvent.keyDown(modal, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(modal, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(vimeoLink);

    // Pressing Escape closes modal, unmounts iframe, and restores focus to button
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("demo-video-modal")).not.toBeInTheDocument();
    expect(screen.queryByTestId("demo-video-iframe")).not.toBeInTheDocument();
    expect(watchBtn).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => {
      expect(document.activeElement).toBe(watchBtn);
    });
  });

  it("types 'how do bees fly' with spaces in the hero input, the composer, and the lesson ask field without swallowing Space (#161)", async () => {
    const user = userEvent.setup();

    // 1. Landing hero input -> opens Composer modal -> typing "how do bees fly" preserves spaces
    const { unmount: unmountLanding } = render(<LandingPage />);
    const heroInput = screen.getByLabelText(
      /what do you wonder about/i
    ) as HTMLTextAreaElement;

    await user.click(heroInput);
    const dialog = await screen.findByRole("dialog", {
      name: /lesson composer/i,
    });
    const modalTextarea = within(dialog).getByLabelText(
      /what do you want to learn/i
    ) as HTMLTextAreaElement;
    modalTextarea.focus();

    await user.type(modalTextarea, "how do bees fly");
    expect(modalTextarea.value).toBe("how do bees fly");
    expect(modalTextarea.value).toContain(" ");
    expect(heroInput.value).toBe("how do bees fly");
    expect(heroInput.value).toContain(" ");

    // Dismiss Composer modal via Escape -> focus returns to hero textarea -> typing directly into hero input also keeps spaces
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /lesson composer/i })
      ).not.toBeInTheDocument();
    });
    await user.clear(heroInput);
    await user.type(heroInput, "how do bees fly");
    expect(heroInput.value).toBe("how do bees fly");
    expect(heroInput.value).toContain(" ");
    unmountLanding();

    // 2. Inline Composer on /dashboard -> typing "how do bees fly" preserves spaces
    const { unmount: unmountCreate } = render(
      <CreatePanel variant="dashboard" />
    );
    const inlineTextarea = screen.getByLabelText(
      /what do you want to learn/i
    ) as HTMLTextAreaElement;
    await user.type(inlineTextarea, "how do bees fly");
    expect(inlineTextarea.value).toBe("how do bees fly");
    expect(inlineTextarea.value).toContain(" ");
    unmountCreate();

    // 3. Lesson page ask field (with Player keyboard shortcut listener mounted) -> Space inserts spaces instead of toggling playback
    act(() => {
      usePlayerStore.getState().reset();
      usePlayerStore.getState().pause("voice");
      useSessionStore.setState({
        audioUnlocked: true,
        micPermission: "denied",
        micMuted: true,
      });
    });

    const { unmount: unmountLesson } = render(
      <div>
        <Player lessonId="demo-heart" />
        <ListeningIndicator lessonId="demo-heart" />
      </div>
    );

    const askInput = screen.getByTestId(
      "listening-type-input"
    ) as HTMLInputElement;
    await user.type(askInput, "how do bees fly");
    expect(askInput.value).toBe("how do bees fly");
    expect(askInput.value).toContain(" ");
    expect(usePlayerStore.getState().status).toBe("paused");
    unmountLesson();

    // 4. Editable-target guard covers input, textarea, select, contenteditable, and nested children
    const host = document.createElement("div");
    const inp = document.createElement("input");
    const ta = document.createElement("textarea");
    const sel = document.createElement("select");
    const ce = document.createElement("div");
    ce.setAttribute("contenteditable", "true");
    const nestedSpan = document.createElement("span");
    ce.appendChild(nestedSpan);
    host.append(inp, ta, sel, ce);

    expect(isEditableEventTarget(inp)).toBe(true);
    expect(isEditableEventTarget(ta)).toBe(true);
    expect(isEditableEventTarget(sel)).toBe(true);
    expect(isEditableEventTarget(ce)).toBe(true);
    expect(isEditableEventTarget(nestedSpan)).toBe(true);
    expect(isEditableEventTarget(host)).toBe(false);
  });

  it("opens Composer modal when focusing/clicking hero question and submits directly to /lesson/<id> (/lesson/heart in fixture mode)", async () => {
    expect(buildDashboardHref("How do bike gears work?")).toBe(
      "/dashboard?topic=How%20do%20bike%20gears%20work%3F"
    );
    expect(buildDashboardHref("   ")).toBe("/dashboard");

    render(<LandingPage />);

    // Open gear menu and pick Kid + Video clips before opening the composer modal
    fireEvent.click(screen.getByRole("button", { name: /lesson settings/i }));
    fireEvent.click(screen.getByRole("radio", { name: "Kid" }));
    fireEvent.click(screen.getByRole("radio", { name: /video clips/i }));

    // Focusing/clicking hero input opens the minimalist Field Guide Composer modal
    const input = screen.getByLabelText(/what do you wonder about/i);
    fireEvent.focus(input);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();

    // Preserves selected audience & style inside the modal's Settings popover
    fireEvent.click(
      within(dialog).getByTestId("composer-settings-trigger")
    );
    const settingsPopover = within(dialog).getByTestId(
      "composer-settings-popover"
    );
    expect(
      within(settingsPopover).getByRole("button", { name: "Kid" })
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(settingsPopover).getByRole("button", { name: "Video clips" })
    ).toHaveAttribute("aria-pressed", "true");

    // Fill question inside modal and submit -> navigates directly to /lesson/heart (never /dashboard)
    const modalTextarea = within(dialog).getByLabelText(
      /what do you want to learn/i
    );
    fireEvent.change(modalTextarea, {
      target: { value: "Why does a shorter string sound higher?" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /^create video$/i })
    );

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/lesson/heart");
    });

    // Submitting directly via hero button also routes to /lesson/heart
    pushMock.mockReset();
    fireEvent.click(screen.getByRole("button", { name: /start lesson/i }));
    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/lesson/heart");
    });
  });

  it("validates Join a match slug input and routes to /play/<slug>", () => {
    expect(extractMatchSlug("heart-demo")).toBe("heart-demo");
    expect(extractMatchSlug("https://wonderdive.vercel.app/play/heart-demo")).toBe(
      "heart-demo"
    );
    expect(extractMatchSlug("/play/biology_101/")).toBe("biology_101");
    expect(extractMatchSlug("")).toBeNull();
    expect(extractMatchSlug("../admin")).toBeNull();

    render(<LandingPage />);

    const slugField = screen.getByLabelText(/join a match/i);
    const joinBtn = screen.getByRole("button", { name: /^join match$/i });

    // Empty slug displays inline alert and does not navigate
    fireEvent.click(joinBtn);
    expect(screen.getByRole("alert")).toHaveTextContent(/valid match slug/i);
    expect(pushMock).not.toHaveBeenCalled();

    // Valid slug navigates to /play/<slug>
    fireEvent.change(slugField, { target: { value: "heart-demo" } });
    fireEvent.click(joinBtn);
    expect(pushMock).toHaveBeenCalledWith("/play/heart-demo");
  });

  it("runs How it works part explorer and checkpoint demo locally without API submissions", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(<LandingPage />);

    // Switch to step 3: Ask the voice guide
    const step3Tab = screen.getByRole("tab", { name: /ask the voice guide/i });
    fireEvent.click(step3Tab);
    expect(step3Tab).toHaveAttribute("aria-selected", "true");

    // Open part dialog via Tap here cue and dismiss
    fireEvent.click(
      screen.getByRole("button", { name: /tap here to explore outer ring/i })
    );
    expect(
      await screen.findByRole("heading", { name: "Outer ring" })
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /close part explanation/i })
    );

    // Switch to step 5: Answer a checkpoint
    fireEvent.click(screen.getByRole("tab", { name: /answer a checkpoint/i }));
    expect(
      screen.getByText(/what keeps the soft centre inside the disc/i)
    ).toBeInTheDocument();

    // Miss checkpoint -> Replay · no points lost -> Try again -> Correct (+10 points)
    fireEvent.click(screen.getByRole("button", { name: "The nerve root" }));
    expect(screen.getByText(/replay · no points lost/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    fireEvent.click(screen.getByRole("button", { name: "The outer ring" }));
    expect(screen.getByText(/correct · 10 points/i)).toBeInTheDocument();

    // Confirm zero API /v1 calls occurred
    const apiCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes("/v1/")
    );
    expect(apiCalls).toHaveLength(0);
  });

  it("respects prefers-reduced-motion on hero trace and walkthrough tour", () => {
    mockMatchMedia(true);
    render(<LandingPage />);

    const portraitBtn = screen.getByRole("button", {
      name: /draw the explorer illustration again/i,
    });
    expect(portraitBtn).toHaveAttribute("data-reduced-motion", "true");

    // Tour starts paused in reduced motion mode
    expect(
      screen.getByRole("button", { name: "Play tour" })
    ).toBeInTheDocument();
  });

  it("renders CreatePanel at /dashboard and prefills ?topic= from searchParams and URL", async () => {
    // 1. Server component DashboardPage with searchParams Promise
    const ui = await DashboardPage({
      searchParams: Promise.resolve({ topic: "Photosynthesis in desert plants" }),
    });
    const { unmount } = render(ui);

    expect(
      screen.getByLabelText(/what do you want to learn/i)
    ).toHaveValue("Photosynthesis in desert plants");
    unmount();

    // 2. Direct CreatePanel reading ?topic= from window.location.search
    window.history.replaceState(
      {},
      "",
      "/dashboard?topic=How%20do%20bridges%20carry%20weight%3F"
    );
    render(<CreatePanel />);
    await waitFor(() => {
      expect(
        screen.getByLabelText(/what do you want to learn/i)
      ).toHaveValue("How do bridges carry weight?");
    });
  });
});
