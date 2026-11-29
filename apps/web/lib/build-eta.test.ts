import { describe, expect, it } from "vitest";
import {
  computeBuildEta,
  computeMinUnitsToUnlock,
  DEFAULT_SAFETY_MARGIN_MS,
  formatAvgBlockSeconds,
  formatEtaSeconds,
  INITIAL_PLAYABLE_PRIOR_MS,
  measureAvgBlockBuildMs,
  MIN_UNITS_FLOOR,
  type BlockTimingInput,
} from "./build-eta";

describe("lib/build-eta (real per-block pace & no-interruption unlock model, #136)", () => {
  it("enforces never unlocking before 2 units and requires 30% or first 2–3 units", () => {
    expect(MIN_UNITS_FLOOR).toBe(2);
    expect(computeMinUnitsToUnlock(4)).toBe(2); // 50% >= 30%
    expect(computeMinUnitsToUnlock(6)).toBe(2); // 33.3% >= 30%
    expect(computeMinUnitsToUnlock(7)).toBe(3); // 2/7 = 28.6% < 30% -> 3 units
    expect(computeMinUnitsToUnlock(8)).toBe(3); // 3/8 = 37.5% >= 30%
    expect(computeMinUnitsToUnlock(10)).toBe(3); // 3/10 = 30%
    expect(computeMinUnitsToUnlock(12)).toBe(3); // capped at first 3 units unless ETA needs more
    expect(computeMinUnitsToUnlock(1, true)).toBe(1); // single-block completed lesson

    // Only 1 ready block -> never unlocks while still building, even if super fast
    const oneFastBlock = computeBuildEta({
      totalBlocks: 6,
      buildStartedAtMs: 0,
      nowMs: 2_000,
      blocks: [{ idx: 0, status: "ready", durationMs: 9_000, readyAtMs: 2_000 }],
    });
    expect(oneFastBlock.canPlay).toBe(false);
    expect(oneFastBlock.canPlayNowAnyway).toBe(true);
    expect(oneFastBlock.etaToPlaySeconds).toBeGreaterThan(0);
  });

  it("fast build: unlocks immediately once minimum units (30% / 2–3 units) are ready when build outpaces playback", () => {
    // 8-block lesson where each block builds in 4s and narrates for 8s
    const blocksAtTwo: BlockTimingInput[] = [
      { idx: 0, status: "ready", durationMs: 8_000, readyAtMs: 4_000 },
      { idx: 1, status: "ready", durationMs: 8_000, readyAtMs: 8_000 },
    ];

    // At 2/8 (25% < 30%): buffer math is already safe, but unit threshold waits for block 3 (37.5%)
    const atTwo = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 0,
      nowMs: 8_000,
      blocks: blocksAtTwo,
    });
    expect(atTwo.avgBlockBuildMs).toBe(4_000);
    expect(atTwo.willPlayWithoutInterruption).toBe(true);
    expect(atTwo.meetsUnitThreshold).toBe(false);
    expect(atTwo.canPlay).toBe(false);
    expect(atTwo.etaToPlaySeconds).toBe(4); // 1 more 4s block needed

    // At 3/8 (37.5% >= 30%): unlocks immediately with 0s wait!
    const atThree = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 0,
      nowMs: 12_000,
      blocks: [
        ...blocksAtTwo,
        { idx: 2, status: "ready", durationMs: 8_000, readyAtMs: 12_000 },
      ],
    });
    expect(atThree.avgBlockBuildMs).toBe(4_000);
    expect(atThree.canPlay).toBe(true);
    expect(atThree.etaToPlayMs).toBe(0);
    expect(atThree.etaToPlaySeconds).toBe(0);
    expect(formatAvgBlockSeconds(atThree.avgBlockBuildMs)).toBe("~4.0s / block");
  });

  it("slow build: holds Play locked past 30% when later blocks would not finish before playback reaches them, then unlocks once cushion suffices", () => {
    // 6-block lesson: each block takes 15s to build (e.g. heavy F13 drawings) and plays for 7s
    const blocksTwoReady: BlockTimingInput[] = [
      { idx: 0, status: "ready", durationMs: 7_000, readyAtMs: 15_000 },
      { idx: 1, status: "ready", durationMs: 7_000, readyAtMs: 30_000 },
    ];

    // At t=30s: 2/6 (33.3% >= 30%) are ready, BUT remaining 4 blocks need 60s while 5 blocks play in 35s!
    const earlySlow = computeBuildEta({
      totalBlocks: 6,
      buildStartedAtMs: 0,
      nowMs: 30_000,
      safetyMarginMs: 2_000,
      defaultPlaybackDurationMs: 7_000,
      blocks: blocksTwoReady,
    });
    expect(earlySlow.meetsUnitThreshold).toBe(true);
    expect(earlySlow.avgBlockBuildMs).toBe(15_000);
    expect(earlySlow.willPlayWithoutInterruption).toBe(false);
    expect(earlySlow.canPlay).toBe(false);
    expect(earlySlow.canPlayNowAnyway).toBe(true);
    // Block 5 finishes in 60s + 2s margin = 62s; playback before block 5 is 5 * 7s = 35s -> need 27s wait!
    expect(earlySlow.etaToPlaySeconds).toBe(27);

    // Simulate waiting until 4 blocks are ready at t=60s:
    // Remaining 2 blocks take 30s (+2s margin = 32s), while blocks 0..4 give 5 * 7s = 35s of playback >= 32s!
    const fourReadySlow = computeBuildEta({
      totalBlocks: 6,
      buildStartedAtMs: 0,
      nowMs: 60_000,
      safetyMarginMs: 2_000,
      defaultPlaybackDurationMs: 7_000,
      blocks: [
        ...blocksTwoReady,
        { idx: 2, status: "ready", durationMs: 7_000, readyAtMs: 45_000 },
        { idx: 3, status: "ready", durationMs: 7_000, readyAtMs: 60_000 },
      ],
    });
    expect(fourReadySlow.avgBlockBuildMs).toBe(15_000);
    expect(fourReadySlow.willPlayWithoutInterruption).toBe(true);
    expect(fourReadySlow.canPlay).toBe(true);
    expect(fourReadySlow.etaToPlaySeconds).toBe(0);
  });

  it("uneven build: adapts moving average across fast diagrams + slow drawings + parallel waves and adjusts for live stalls", () => {
    // Blocks 0 & 1 arrive nearly in parallel at t=9.5s & t=10.0s (effective 5.0s/block from t=0)
    const parallelPair: BlockTimingInput[] = [
      { idx: 0, status: "ready", durationMs: 6_000, readyAtMs: 9_500 },
      { idx: 1, status: "ready", durationMs: 6_000, readyAtMs: 10_000 },
    ];
    const pacePair = measureAvgBlockBuildMs(parallelPair, {
      buildStartedAtMs: 0,
      nowMs: 10_000,
    });
    expect(pacePair.avgBlockBuildMs).toBe(5_000);

    // Block 2 is a slow F13 labelled drawing arriving 20s later at t=30s -> moving average rises sharply
    const withSlowDrawing: BlockTimingInput[] = [
      ...parallelPair,
      { idx: 2, status: "ready", durationMs: 6_000, readyAtMs: 30_000 },
    ];
    const afterSlow = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 0,
      nowMs: 30_000,
      defaultPlaybackDurationMs: 6_000,
      blocks: withSlowDrawing,
    });
    expect(afterSlow.avgBlockBuildMs!).toBeGreaterThan(10_000);
    // With 5 remaining blocks * ~11.8s = ~59s vs 42s playback, ETA model holds Play locked!
    expect(afterSlow.canPlay).toBe(false);
    expect(afterSlow.etaToPlaySeconds).toBeGreaterThan(10);

    // Subsequent fast diagrams at t=34s and t=38s pull moving average back down so Play unlocks
    const recoveredFast: BlockTimingInput[] = [
      ...withSlowDrawing,
      { idx: 3, status: "ready", durationMs: 8_500, readyAtMs: 34_000 },
      { idx: 4, status: "ready", durationMs: 8_500, readyAtMs: 38_000 },
    ];
    const recovered = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 0,
      nowMs: 38_000,
      defaultPlaybackDurationMs: 8_500,
      blocks: recoveredFast,
    });
    expect(recovered.avgBlockBuildMs!).toBeLessThan(8_500);
    expect(recovered.canPlay).toBe(true);
    expect(recovered.etaToPlaySeconds).toBe(0);

    // Live stall check: if 25s pass with no new block after t=10s (nowMs = 35_000), effective pace scales up
    const stalledPace = measureAvgBlockBuildMs(parallelPair, {
      buildStartedAtMs: 0,
      nowMs: 35_000,
    });
    expect(stalledPace.effectiveBlockBuildMs).toBeGreaterThan(20_000);
    expect(formatEtaSeconds(12.2)).toBe("~12s");
  });

  it("upfront ~1 minute prior (#167): shows 'about 1 minute' from second 0, never 0s/blank/negative, then switches to live ETA", () => {
    expect(INITIAL_PLAYABLE_PRIOR_MS).toBe(60_000);
    expect(DEFAULT_SAFETY_MARGIN_MS).toBe(3_000);

    // Second 0 of build view: 0 ready blocks -> upfront prior (~60s = "about 1 minute")
    const atZero = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 1_000,
      nowMs: 1_000,
      blocks: [],
    });
    expect(atZero.canPlay).toBe(false);
    expect(atZero.usingInitialPrior).toBe(true);
    expect(atZero.etaToPlaySeconds).toBe(60);
    expect(formatEtaSeconds(atZero.etaToPlaySeconds)).toBe("about 1 minute");

    // Even if 75s pass before real block timings arrive, never hits 0s or negative
    const longWaitBeforeFirstBlock = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 1_000,
      nowMs: 76_000,
      blocks: [],
    });
    expect(longWaitBeforeFirstBlock.canPlay).toBe(false);
    expect(longWaitBeforeFirstBlock.etaToPlaySeconds).toBeGreaterThanOrEqual(5);
    expect(formatEtaSeconds(0)).toBe("~1s");
    expect(formatEtaSeconds(-10)).toBe("~1s");
    expect(formatEtaSeconds(null)).toBe("~1s");
    expect(formatEtaSeconds(60)).toBe("about 1 minute");

    // Once real full-block timings arrive, live ETA replaces the upfront prior
    const afterFullMeasured = computeBuildEta({
      totalBlocks: 6,
      buildStartedAtMs: 0,
      nowMs: 14_000,
      blocks: [
        { idx: 0, status: "ready", mode: "fast", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 6_000 },
        { idx: 1, status: "ready", mode: "full", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 14_000 },
      ],
    });
    expect(afterFullMeasured.usingInitialPrior).toBe(false);
    expect(afterFullMeasured.avgBlockBuildMs).toBe(12_000);
    expect(afterFullMeasured.etaToPlaySeconds).toBeGreaterThan(0);
    expect(afterFullMeasured.etaToPlaySeconds).toBeLessThan(55);
  });

  it("full-mode calibration (#167): predicts from slow full block 2 (never fast lane only), enforces 3s margin, and adapts via full moving average", () => {
    // Case 1: Block 1 (fast) AND Block 3 (fast) are BOTH ready quickly while Block 2 (full) is still building!
    // Must NEVER extrapolate from the fast lane only or unlock while Block 2 is missing.
    const fastOnlyBlocks: BlockTimingInput[] = [
      { idx: 0, status: "ready", mode: "fast", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 6_000, buildMs: 4_000 },
      { idx: 1, status: "building", mode: "full", startedAtMs: 2_000 },
      { idx: 2, status: "ready", mode: "fast", durationMs: 8_000, startedAtMs: 10_000, readyAtMs: 14_000, buildMs: 4_000 },
    ];
    const fastOnlyEta = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 0,
      nowMs: 14_000,
      blocks: fastOnlyBlocks,
    });
    expect(fastOnlyEta.avgBlockBuildMs).toBeNull();
    expect(fastOnlyEta.usingInitialPrior).toBe(true);
    expect(fastOnlyEta.canPlay).toBe(false);
    expect(fastOnlyEta.canPlayNowAnyway).toBe(true);

    // Case 2: Block 2 (full) finishes SLOW (20s build) while Block 1 & Block 3 were fast (4s)!
    // ETA MUST calibrate to 20s (ignoring fast blocks 1 & 3) and keep Play locked!
    const slowBlock2: BlockTimingInput[] = [
      { idx: 0, status: "ready", mode: "fast", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 6_000, buildMs: 4_000 },
      { idx: 1, status: "ready", mode: "full", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 22_000, buildMs: 20_000 },
      { idx: 2, status: "ready", mode: "fast", durationMs: 8_000, startedAtMs: 10_000, readyAtMs: 14_000, buildMs: 4_000 },
    ];
    const afterSlowFull = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 0,
      nowMs: 22_000,
      defaultPlaybackDurationMs: 8_000,
      blocks: slowBlock2,
    });
    expect(afterSlowFull.avgBlockBuildMs).toBe(20_000);
    expect(afterSlowFull.usingInitialPrior).toBe(false);
    // 5 remaining blocks * 20s = 100s + 3s margin = 103s vs 7 * 8s = 56s playback -> 47s deficit!
    expect(afterSlowFull.canPlay).toBe(false);
    expect(afterSlowFull.canPlayNowAnyway).toBe(true);
    expect(afterSlowFull.etaToPlaySeconds).toBe(47);

    // Case 3: Subsequent full blocks (4, 5, 6) stream in parallel every 7s -> full moving average adapts down,
    // and once remaining blocks finish <= playback start - 3s margin, Play unlocks!
    const streamingFull: BlockTimingInput[] = [
      ...slowBlock2,
      { idx: 3, status: "ready", mode: "full", durationMs: 8_000, startedAtMs: 10_000, readyAtMs: 29_000 },
      { idx: 4, status: "ready", mode: "full", durationMs: 8_000, startedAtMs: 10_000, readyAtMs: 36_000 },
      { idx: 5, status: "ready", mode: "full", durationMs: 8_000, startedAtMs: 10_000, readyAtMs: 43_000 },
    ];
    const unlockedEta = computeBuildEta({
      totalBlocks: 8,
      buildStartedAtMs: 0,
      nowMs: 43_000,
      defaultPlaybackDurationMs: 8_000,
      blocks: streamingFull,
    });
    expect(unlockedEta.avgBlockBuildMs!).toBeLessThan(12_000);
    expect(unlockedEta.canPlay).toBe(true);
    expect(unlockedEta.etaToPlaySeconds).toBe(0);

    // Case 4: Exact 3s safety margin boundary on a 3-block lesson (2 playable blocks ready, 1 remaining).
    // 2 blocks play for 16s; remaining block finishes in 13.1s + 3s margin = 16.1s > 16s -> LOCKED.
    const marginTight = computeBuildEta({
      totalBlocks: 3,
      buildStartedAtMs: 0,
      nowMs: 15_100,
      blocks: [
        { idx: 0, status: "ready", mode: "fast", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 5_000, buildMs: 3_000 },
        { idx: 1, status: "ready", mode: "full", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 15_100, buildMs: 13_100 },
        { idx: 2, status: "building", mode: "full", startedAtMs: 15_100 },
      ],
    });
    expect(marginTight.canPlay).toBe(false);

    // With 13.0s full build + 3.0s margin = 16.0s <= 16.0s playback -> UNLOCKED!
    const marginExact = computeBuildEta({
      totalBlocks: 3,
      buildStartedAtMs: 0,
      nowMs: 15_000,
      blocks: [
        { idx: 0, status: "ready", mode: "fast", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 5_000, buildMs: 3_000 },
        { idx: 1, status: "ready", mode: "full", durationMs: 8_000, startedAtMs: 2_000, readyAtMs: 15_000, buildMs: 13_000 },
        { idx: 2, status: "building", mode: "full", startedAtMs: 15_000 },
      ],
    });
    expect(marginExact.canPlay).toBe(true);
  });
});
