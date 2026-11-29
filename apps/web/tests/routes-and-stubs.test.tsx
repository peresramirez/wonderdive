import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LessonTheatre } from "@/app/lesson/[id]/LessonTheatre";
import { CreatePanel } from "@/components/create/CreatePanel";
import { JoinGate } from "@/components/leaderboard/JoinGate";
import { usePlayerStore } from "@/lib/player-store";

const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
  }),
}));

describe("Routes and component stubs", () => {
  beforeEach(() => {
    pushMock.mockReset();
    usePlayerStore.getState().reset("heart");
  });

  it("renders CreatePanel with game headline and navigates to /lesson/heart on submit", async () => {
    const { container } = render(<CreatePanel />);
    expect(
      container.querySelector('[data-stub="CreatePanel"]')
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        name: /learning doesn't have to be boring/i,
      })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^create video$/i }));
    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/lesson/heart");
    });
  });

  it("renders LessonTheatre (/lesson/heart) with Player, VoiceLayer, QuizLayer, Hud, and toggleable LeaderboardPanel", async () => {
    const { container } = render(<LessonTheatre lessonId="heart" />);

    await waitFor(() => {
      expect(screen.getAllByText("You").length).toBeGreaterThan(0);
      expect(screen.getByText(/2 boss checkpoints armed/i)).toBeInTheDocument();
    });

    expect(container.querySelector('[data-stub="Hud"]')).toBeInTheDocument();
    expect(container.querySelector('[data-stub="Player"]')).toBeInTheDocument();
    expect(
      container.querySelector('[data-stub="VoiceLayer"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-stub="QuizLayer"]')
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-stub="LeaderboardPanel"]')
    ).toBeInTheDocument();

    // Toggle LeaderboardPanel closed and open again
    const toggleBtn = screen.getByTestId("toggle-leaderboard");
    fireEvent.click(toggleBtn);
    expect(
      container.querySelector('[data-stub="LeaderboardPanel"]')
    ).not.toBeInTheDocument();

    fireEvent.click(toggleBtn);
    expect(
      container.querySelector('[data-stub="LeaderboardPanel"]')
    ).toBeInTheDocument();
  });

  it("renders JoinGate (/play/[slug]) and invokes onJoined with sanitized player session", async () => {
    const onJoined = vi.fn();
    const { container } = render(
      <JoinGate slug="heart-demo" onJoined={onJoined} />
    );

    expect(
      container.querySelector('[data-stub="JoinGate"]')
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/your nickname/i), {
      target: { value: "NovaDive" },
    });
    fireEvent.click(screen.getByRole("button", { name: /enter match/i }));

    await waitFor(() => {
      expect(onJoined).toHaveBeenCalledWith(
        expect.objectContaining({
          lesson_id: "heart",
          player: expect.objectContaining({ display_name: "NovaDive" }),
        })
      );
    });
  });
});
