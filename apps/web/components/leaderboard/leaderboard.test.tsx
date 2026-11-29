import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaySharedLesson } from "@/app/play/[slug]/PlaySharedLesson";
import { JoinGate } from "@/components/leaderboard/JoinGate";
import { LeaderboardPanel } from "@/components/leaderboard/LeaderboardPanel";
import {
  cleanJoinInput,
  escapeHtml,
  sanitizeLeaderboardName,
  validateJoinDisplayName,
} from "@/components/leaderboard/sanitize";
import {
  clearJoinedSessions,
  setJoinedSession,
} from "@/components/leaderboard/session";
import { EndScreen } from "@/components/shell/EndScreen";
import lessonHeartJson from "@/fixtures/lesson-heart.json";
import * as api from "@/lib/api";
import { resetAuthSessionState } from "@/lib/auth";
import { resetFlagsCache } from "@/lib/flags";
import { usePlayerStore } from "@/lib/player-store";
import { useSessionStore } from "@/lib/session-store";
import type { LessonResponse } from "@/lib/types";

const HEART_LESSON = lessonHeartJson as unknown as LessonResponse;

describe("Share + JoinGate + Shared LessonShell + Live Leaderboard (#15 & #142)", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    window.localStorage.clear();
    clearJoinedSessions();
    resetAuthSessionState();
    resetFlagsCache();
    useSessionStore.getState().resetSession();
    usePlayerStore.getState().reset("heart");
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("sanitizes, caps to 24 chars, blocks profanity, and HTML-escapes untrusted names", () => {
    expect(escapeHtml(`<img src=x onerror="alert('xss')">`)).toBe(
      "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;"
    );

    expect(cleanJoinInput("  <script>Ada Lovelace</script>  ")).toBe(
      "scriptAda Lovelace/scrip"
    );
    expect(cleanJoinInput("A".repeat(40))).toHaveLength(24);
    expect(cleanJoinInput("Nova\u0000\u202EDive")).toBe("NovaDive");

    expect(validateJoinDisplayName("   ").ok).toBe(false);
    expect(validateJoinDisplayName("<>").ok).toBe(false);
    expect(validateJoinDisplayName("fuck that").ok).toBe(false);

    const valid = validateJoinDisplayName("  Captain ATP  ");
    expect(valid).toEqual({ ok: true, value: "Captain ATP" });

    expect(sanitizeLeaderboardName("<b>Max\u202E</b>")).toBe("<b>Max</b>");
    expect(sanitizeLeaderboardName("   ")).toBe("Explorer");
  });

  it("Share button calls POST /v1/lessons/{id}/share for creators and reuses /play/<slug> directly for joined players", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const shareSpy = vi.spyOn(api, "shareLesson");

    const { unmount } = render(<LeaderboardPanel lessonId="heart" />);

    const shareButton = await screen.findByTestId("share-lesson-button");
    fireEvent.click(shareButton);

    await waitFor(() => {
      expect(shareSpy).toHaveBeenCalledWith("heart", {
        visibility: "unlisted",
      });
      expect(writeTextMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/play\/heart-demo$/)
      );
    });

    const banner = await screen.findByTestId("share-link-banner");
    expect(banner).toHaveTextContent("/play/heart-demo");
    expect(shareButton).toHaveTextContent(/copied/i);
    unmount();

    // Joined player already has a slug in session -> copies `/play/heart-demo` without calling creator-only `/share`
    shareSpy.mockClear();
    writeTextMock.mockClear();
    const joined = await api.joinSharedLesson("heart-demo", {
      display_name: "pepe",
    });
    setJoinedSession({
      slug: "heart-demo",
      lessonId: joined.lesson_id,
      player: joined.player,
    });

    render(
      <LeaderboardPanel
        lessonId={joined.lesson_id}
        currentPlayer={joined.player}
      />
    );
    fireEvent.click(await screen.findByTestId("share-lesson-button"));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/play\/heart-demo$/)
      );
    });
    expect(shareSpy).not.toHaveBeenCalled();
  });

  it("JoinGate renders 'Your name?', opens Field Guide LessonShell in player mode (no sidebar leaderboard), and exposes leaderboard via ⋯ menu & EndScreen", async () => {
    const { container } = render(<PlaySharedLesson slug="heart-demo" />);

    expect(
      screen.getByRole("heading", { name: /your name\?/i })
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Entering opens the lesson: watch the plates draw themselves and climb the live leaderboard."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/dark lesson theatre/i)).not.toBeInTheDocument();

    const input = screen.getByLabelText(/your name/i);
    expect(input).toHaveAttribute("maxLength", "24");

    // Empty submission shows accessible validation error
    fireEvent.click(screen.getByRole("button", { name: /enter match/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/24 characters/i);

    // Bracket-only submission is rejected instead of slipping through
    fireEvent.change(input, { target: { value: "<>" } });
    fireEvent.click(screen.getByRole("button", { name: /enter match/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/valid name/i);

    // XSS attempt is stripped/escaped and capped to <= 24 chars, then renders LessonShell in player mode
    fireEvent.change(input, {
      target: { value: "<img onerror=1>StarPilot" },
    });
    fireEvent.click(screen.getByRole("button", { name: /enter match/i }));

    await waitFor(() => {
      expect(screen.getByTestId("lesson-shell")).toHaveAttribute(
        "data-shell-mode",
        "player"
      );
      expect(container.querySelector('[data-stub="Player"]')).toBeInTheDocument();
    });

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img[onerror]")).toBeNull();

    // TopBar visibly displays "Playing as <name>", Field Guide controls + chapters + voice layer are mounted
    const badge = screen.getByTestId("topbar-player-badge");
    expect(badge).toHaveTextContent("Playing as img onerror=1StarPilot");
    expect(screen.getByTestId("chapters-strip")).toBeInTheDocument();
    expect(screen.getByTestId("controls-panel")).toBeInTheDocument();
    expect(container.querySelector("#lesson-overlays")).toBeInTheDocument();

    // Leaderboard is NEVER shown as a sidebar during the lesson
    expect(
      container.querySelector('[data-stub="LeaderboardPanel"]')
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("toggle-leaderboard")).not.toBeInTheDocument();

    // Reachable on-demand from TopBar "⋯" menu -> "🏆 Leaderboard" modal
    fireEvent.click(screen.getByTestId("topbar-menu"));
    const menuLbAction = await screen.findByTestId("topbar-leaderboard-action");
    expect(menuLbAction).toHaveTextContent(/leaderboard/i);
    fireEvent.click(menuLbAction);

    const lbModal = await screen.findByTestId("topbar-leaderboard-modal");
    expect(
      within(lbModal).getByText("img onerror=1StarPilot")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("topbar-leaderboard-close"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("topbar-leaderboard-modal")
      ).not.toBeInTheDocument();
    });

    // Shown at the end of the lesson on EndScreen
    act(() => {
      useSessionStore.getState().setAudioUnlocked(true);
      usePlayerStore.getState().setStatus("ended");
    });

    const finishBtn = await screen.findByTestId("finish-lesson-btn");
    fireEvent.click(finishBtn);

    const endLb = await screen.findByTestId("end-screen-leaderboard");
    await waitFor(() => {
      expect(
        within(endLb).getByText("img onerror=1StarPilot")
      ).toBeInTheDocument();
    });
    const myRow = within(endLb)
      .getByText("img onerror=1StarPilot")
      .closest("li");
    expect(myRow).toHaveAttribute("data-is-me", "true");
    expect(within(myRow as HTMLElement).getByText("You")).toBeInTheDocument();
  });

  it("escapes HTML/XSS payloads in LeaderboardPanel rows and supports standalone collapsible toggle", async () => {
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      lesson_id: "heart",
      players: [
        {
          rank: 1,
          user_id: "u-xss",
          name: "<script>alert(1)</script>",
          points: 40,
          streak: 3,
          is_me: false,
        },
        {
          rank: 2,
          user_id: "u-img",
          name: "<img src=x onerror=1>",
          points: 20,
          streak: 1,
          is_me: true,
        },
      ],
      me: null,
    });

    const { container } = render(
      <LeaderboardPanel lessonId="heart" collapsible={true} />
    );

    const row1 = await screen.findByTestId("leaderboard-row-1");
    const row2 = await screen.findByTestId("leaderboard-row-2");

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(row1.innerHTML).toContain("&lt;script&gt;alert(1)&lt;/script");
    expect(row2.innerHTML).toContain("&lt;img src=x onerror=1&gt;");
    expect(row2).toHaveAttribute("data-is-me", "true");
    expect(within(row2).getByText("You")).toBeInTheDocument();

    // Collapse and re-open standalone toggle
    fireEvent.click(screen.getByTestId("leaderboard-panel-toggle"));
    expect(
      container.querySelector('[data-stub="LeaderboardPanel"]')
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("leaderboard-panel-toggle"));
    expect(
      await screen.findByTestId("leaderboard-row-1")
    ).toBeInTheDocument();
  });

  it("EndScreen leaderboard slices top 5 rows and pins 'You' when ranked outside top 5", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      lesson_id: "heart",
      players: Array.from({ length: 8 }, (_, idx) => ({
        rank: idx + 1,
        user_id: idx === 6 ? "u-pepe" : `u-${idx + 1}`,
        name: idx === 6 ? "pepe" : `TopPlayer${idx + 1}`,
        points: 100 - idx * 10,
        streak: 2,
        is_me: idx === 6,
      })),
      me: {
        rank: 7,
        user_id: "u-pepe",
        name: "pepe",
        points: 40,
        streak: 2,
        is_me: true,
      },
    });

    render(
      <EndScreen
        lessonId="heart"
        title={HEART_LESSON.title}
        player={{
          user_id: "u-pepe",
          display_name: "pepe",
          points: 40,
          streak: 2,
        }}
        onReplay={vi.fn()}
      />
    );

    const endLb = await screen.findByTestId("end-screen-leaderboard");
    expect(await within(endLb).findByTestId("leaderboard-row-1")).toBeInTheDocument();
    expect(within(endLb).getByTestId("leaderboard-row-5")).toBeInTheDocument();
    expect(within(endLb).queryByTestId("leaderboard-row-6")).not.toBeInTheDocument();

    expect(within(endLb).getByText(/your rank/i)).toBeInTheDocument();
    const pinnedPepe = within(endLb).getByTestId("leaderboard-row-7");
    expect(pinnedPepe).toHaveAttribute("data-is-me", "true");
    expect(pinnedPepe).toHaveTextContent("pepe");
    expect(pinnedPepe).toHaveTextContent("40 XP");
    expect(within(pinnedPepe).getByText("You")).toBeInTheDocument();
  });

  it("pins visitor's own rank below top 10 when LeaderboardResponse.me is outside top list", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    vi.spyOn(api, "getLeaderboard").mockResolvedValue({
      lesson_id: "heart",
      players: Array.from({ length: 10 }, (_, idx) => ({
        rank: idx + 1,
        user_id: `u-${idx + 1}`,
        name: `TopPlayer${idx + 1}`,
        points: 100 - idx * 5,
        streak: 2,
        is_me: false,
      })),
      me: {
        rank: 14,
        user_id: "u-visitor",
        name: "Underdog",
        points: 10,
        streak: 1,
        is_me: true,
      },
    });

    render(<LeaderboardPanel lessonId="heart" />);

    expect(await screen.findByText(/your rank/i)).toBeInTheDocument();
    const pinnedRow = await screen.findByTestId("leaderboard-row-14");
    expect(pinnedRow).toHaveAttribute("data-is-me", "true");
    expect(pinnedRow).toHaveTextContent("Underdog");
    expect(pinnedRow).toHaveTextContent("10 XP");
    expect(within(pinnedRow).getByText("You")).toBeInTheDocument();
  });

  it("syncs points live across two windows in fixture mode while preserving each window's 'You' highlight", async () => {
    const alice = {
      user_id: "player-alice",
      display_name: "Alice",
      points: 0,
      streak: 0,
    };
    const bob = {
      user_id: "player-bob",
      display_name: "Bob",
      points: 0,
      streak: 0,
    };

    await api.joinSharedLesson("heart-demo", { display_name: "Alice" });
    await api.joinSharedLesson("heart-demo", { display_name: "Bob" });

    const windowA = render(
      <div data-testid="window-a">
        <LeaderboardPanel lessonId="heart" currentPlayer={alice} />
      </div>
    );
    const windowB = render(
      <div data-testid="window-b">
        <LeaderboardPanel lessonId="heart" currentPlayer={bob} />
      </div>
    );

    const viewA = within(windowA.getByTestId("window-a"));
    const viewB = within(windowB.getByTestId("window-b"));

    await waitFor(() => {
      expect(viewA.getByText("Alice")).toBeInTheDocument();
      expect(viewA.getByText("Bob")).toBeInTheDocument();
      expect(viewB.getByText("Alice")).toBeInTheDocument();
      expect(viewB.getByText("Bob")).toBeInTheDocument();
    });

    // Window A highlights Alice as "You", NOT Bob; Window B highlights Bob as "You", NOT Alice
    const aliceInA = viewA.getByText("Alice").closest("li");
    const bobInA = viewA.getByText("Bob").closest("li");
    const aliceInB = viewB.getByText("Alice").closest("li");
    const bobInB = viewB.getByText("Bob").closest("li");

    expect(aliceInA).toHaveAttribute("data-is-me", "true");
    expect(bobInA).toHaveAttribute("data-is-me", "false");
    expect(aliceInB).toHaveAttribute("data-is-me", "false");
    expect(bobInB).toHaveAttribute("data-is-me", "true");

    // Simulate Bob answering both checkpoints (+10 XP then +20 XP = 30 XP, overtaking Maya at 25 XP)
    await act(async () => {
      await api.submitQuizAnswer("quiz-heart-1", {
        quiz_id: "quiz-heart-1",
        answer: "Left atrium",
        ms: 1800,
      });
      await api.submitQuizAnswer("quiz-heart-2", {
        quiz_id: "quiz-heart-2",
        answer: "Inner membrane",
        ms: 2100,
      });
    });

    // Both Window A and Window B see Bob climb to #1 with 30 XP and 🔥2 while keeping their own "You" badge!
    await waitFor(() => {
      const topRowA = viewA.getByTestId("leaderboard-row-1");
      const topRowB = viewB.getByTestId("leaderboard-row-1");

      expect(topRowA).toHaveTextContent("Bob");
      expect(topRowA).toHaveTextContent("30 XP");
      expect(topRowA).toHaveTextContent("🔥2");
      expect(topRowA).toHaveAttribute("data-is-me", "false");

      expect(topRowB).toHaveTextContent("Bob");
      expect(topRowB).toHaveTextContent("30 XP");
      expect(topRowB).toHaveTextContent("🔥2");
      expect(topRowB).toHaveAttribute("data-is-me", "true");
    });

    // Now Alice scores in another window via BroadcastChannel + localStorage
    await act(async () => {
      window.localStorage.setItem(
        "wonderdive:fixture:leaderboard",
        JSON.stringify([
          { name: "Alice", points: 40, streak: 3 },
          { name: "Bob", points: 30, streak: 2 },
        ])
      );
      const ch = new BroadcastChannel("wonderdive:fixture-events");
      ch.postMessage({
        type: "leaderboard.updated",
        lesson_id: "heart",
        players: [
          { rank: 1, name: "Alice", points: 40, streak: 3, is_me: true },
          { rank: 2, name: "Bob", points: 30, streak: 2, is_me: false },
        ],
      });
      ch.close();
    });

    await waitFor(() => {
      const topRowA = viewA.getByTestId("leaderboard-row-1");
      const topRowB = viewB.getByTestId("leaderboard-row-1");
      const secondRowB = viewB.getByTestId("leaderboard-row-2");

      expect(topRowA).toHaveTextContent("Alice");
      expect(topRowA).toHaveTextContent("40 XP");
      expect(topRowA).toHaveAttribute("data-is-me", "true");

      expect(topRowB).toHaveTextContent("Alice");
      expect(topRowB).toHaveTextContent("40 XP");
      expect(topRowB).toHaveAttribute("data-is-me", "false");

      expect(secondRowB).toHaveTextContent("Bob");
      expect(secondRowB).toHaveAttribute("data-is-me", "true");
    });
  });

  it("calls Supabase anonymous sign-in in live mode before POST /v1/play/{slug}/join", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.wonderdive.test");
    const signInAnonymouslyMock = vi.fn().mockResolvedValue({
      data: {
        session: {
          access_token: "anon-jwt-token",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      },
      error: null,
    });

    const supabaseMod = await import("@/lib/supabase");
    vi.spyOn(supabaseMod, "getSupabaseBrowserClient").mockReturnValue({
      auth: {
        getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
        signInAnonymously: signInAnonymouslyMock,
      },
    } as unknown as ReturnType<typeof supabaseMod.getSupabaseBrowserClient>);

    const joinSpy = vi.spyOn(api, "joinSharedLesson").mockResolvedValue({
      lesson_id: "lesson-live-1",
      player: {
        user_id: "anon-uuid-1",
        display_name: "LiveRunner",
        points: 0,
        streak: 0,
      },
    });

    const onJoined = vi.fn();
    render(<JoinGate slug="live-slug" onJoined={onJoined} />);

    fireEvent.change(screen.getByLabelText(/your name/i), {
      target: { value: "LiveRunner" },
    });
    fireEvent.click(screen.getByRole("button", { name: /enter match/i }));

    await waitFor(() => {
      expect(signInAnonymouslyMock).toHaveBeenCalledTimes(1);
      expect(joinSpy).toHaveBeenCalledWith("live-slug", {
        display_name: "LiveRunner",
      });
      expect(onJoined).toHaveBeenCalledWith(
        expect.objectContaining({
          lesson_id: "lesson-live-1",
        })
      );
    });
  });
});
