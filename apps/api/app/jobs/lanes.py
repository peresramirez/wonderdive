"""Priority-scheduled vendor lanes for the progressive lesson block builder.

Implements the four per-vendor queues from `docs/architecture.md` §3b:
- `f13`:       2 requests/s pacing (550 ms min start spacing), priority = segment index.
- `tts`:       max 2 concurrent Gradium sessions, priority = segment index.
- `animation`: configurable Gemini concurrency (default 6), priority = segment index.
- `sandbox`:   1 concurrent run per lesson's warm Google DeepMind sandbox, priority = block index.

Lower numeric priority runs first (`0` = segment 0, `1` = segment 1, ..., `50+` = prefetch).
Equal-priority tasks execute in FIFO order.
"""
from __future__ import annotations

import asyncio
import heapq
import itertools
import os
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, TypeVar

T = TypeVar("T")

DEFAULT_F13_CONCURRENCY = 4
DEFAULT_F13_MIN_INTERVAL_S = 0.55  # F13 Espresso account limit: 2 req/s
DEFAULT_TTS_CONCURRENCY = 2  # Gradium account limit: 2 concurrent sessions
DEFAULT_ANIMATION_CONCURRENCY = 6  # Configurable via LESSON_ANIM_CONCURRENCY
DEFAULT_SANDBOX_CONCURRENCY = 1  # One warm Managed-Agent sandbox per lesson

PREFETCH_PRIORITY_BASE = 50
BACKGROUND_PRIORITY_BASE = 100


def priority_for_segment(segment_idx: int) -> int:
    """Return lane priority for a 0-based segment index (segments 0 and 1 run first)."""
    return max(0, int(segment_idx))


def priority_for_prefetch(scene_idx: int) -> int:
    """Return low priority for speculative F13 prefetches so live segments always win."""
    return PREFETCH_PRIORITY_BASE + max(0, int(scene_idx))


@dataclass(frozen=True)
class LaneStats:
    """Point-in-time snapshot of a priority lane's utilization and timings."""

    name: str
    max_concurrency: int
    min_interval_s: float
    active: int
    peak_active: int
    waiting: int
    completed: int
    failed: int
    total_wait_ms: int
    total_run_ms: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "max_concurrency": self.max_concurrency,
            "min_interval_s": self.min_interval_s,
            "active": self.active,
            "peak_active": self.peak_active,
            "waiting": self.waiting,
            "completed": self.completed,
            "failed": self.failed,
            "total_wait_ms": self.total_wait_ms,
            "total_run_ms": self.total_run_ms,
        }


class PriorityLane:
    """Async concurrency + optional rate-paced queue ordered by `(priority, fifo_seq)`."""

    def __init__(
        self,
        name: str,
        *,
        max_concurrency: int,
        min_interval_s: float = 0.0,
    ) -> None:
        if max_concurrency < 1:
            raise ValueError("max_concurrency must be >= 1")
        if min_interval_s < 0.0:
            raise ValueError("min_interval_s must be >= 0")

        self.name = name
        self._max_concurrency = max_concurrency
        self._min_interval_s = float(min_interval_s)

        self._active = 0
        self._peak_active = 0
        self._completed = 0
        self._failed = 0
        self._total_wait_ms = 0
        self._total_run_ms = 0

        self._seq = itertools.count()
        self._waiters: list[tuple[int, int, asyncio.Future[None]]] = []
        self._next_start_mono = 0.0

    @property
    def max_concurrency(self) -> int:
        return self._max_concurrency

    @property
    def min_interval_s(self) -> float:
        return self._min_interval_s

    @property
    def active(self) -> int:
        return self._active

    @property
    def peak_active(self) -> int:
        return self._peak_active

    @property
    def waiting(self) -> int:
        return sum(1 for _, _, fut in self._waiters if not fut.done())

    def stats(self) -> LaneStats:
        return LaneStats(
            name=self.name,
            max_concurrency=self._max_concurrency,
            min_interval_s=self._min_interval_s,
            active=self._active,
            peak_active=self._peak_active,
            waiting=self.waiting,
            completed=self._completed,
            failed=self._failed,
            total_wait_ms=self._total_wait_ms,
            total_run_ms=self._total_run_ms,
        )

    def _wake_next(self) -> bool:
        """Hand off an active slot to the highest-priority live waiter. Returns True if handed off."""
        while self._waiters:
            _prio, _seq, fut = heapq.heappop(self._waiters)
            if fut.done():
                continue
            fut.set_result(None)
            return True
        return False

    async def acquire(self, priority: int = 0) -> int:
        """Acquire a slot ordered by `priority` (lower runs first). Returns wait duration in ms."""
        t_wait = time.perf_counter()
        loop = asyncio.get_running_loop()

        if self._active < self._max_concurrency and not self._waiters:
            self._active += 1
            if self._active > self._peak_active:
                self._peak_active = self._active
        else:
            fut: asyncio.Future[None] = loop.create_future()
            heapq.heappush(self._waiters, (int(priority), next(self._seq), fut))
            try:
                await fut
            except BaseException:
                # If the slot was already granted to `fut` before cancellation was delivered,
                # release it immediately so the lane never leaks capacity.
                if fut.done() and not fut.cancelled():
                    self.release()
                raise

        if self._min_interval_s > 0.0:
            now = time.monotonic()
            scheduled = max(now, self._next_start_mono)
            self._next_start_mono = scheduled + self._min_interval_s
            delay = scheduled - now
            if delay > 0.0:
                try:
                    await asyncio.sleep(delay)
                except BaseException:
                    self.release()
                    raise

        wait_ms = round((time.perf_counter() - t_wait) * 1000)
        self._total_wait_ms += wait_ms
        return wait_ms

    def release(self) -> None:
        """Release a slot, immediately handing it to the highest-priority queued waiter if any."""
        if self._wake_next():
            return
        self._active = max(0, self._active - 1)

    @asynccontextmanager
    async def slot(self, priority: int = 0) -> AsyncIterator[None]:
        """Async context manager holding a priority-scheduled lane slot."""
        await self.acquire(priority)
        try:
            yield
        finally:
            self.release()

    async def run(
        self,
        priority: int,
        fn: Callable[[], Awaitable[T]],
        *,
        label: str = "",
    ) -> T:
        """Execute `fn` inside a priority-scheduled slot and record run/wait timings."""
        _ = label
        await self.acquire(priority)
        t_run = time.perf_counter()
        try:
            result = await fn()
            self._completed += 1
            return result
        except BaseException:
            self._failed += 1
            raise
        finally:
            self._total_run_ms += round((time.perf_counter() - t_run) * 1000)
            self.release()


def _env_int(name: str, default: int, *, minimum: int = 1, maximum: int = 32) -> int:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(minimum, min(maximum, val))


class LessonLanes:
    """Per-lesson set of priority vendor lanes (`f13`, `tts`, `animation`, `sandbox`)."""

    def __init__(
        self,
        *,
        f13_concurrency: int = DEFAULT_F13_CONCURRENCY,
        f13_min_interval_s: float = DEFAULT_F13_MIN_INTERVAL_S,
        tts_concurrency: int = DEFAULT_TTS_CONCURRENCY,
        animation_concurrency: int | None = None,
        sandbox_concurrency: int = DEFAULT_SANDBOX_CONCURRENCY,
    ) -> None:
        anim_conc = (
            animation_concurrency
            if animation_concurrency is not None
            else _env_int("LESSON_ANIM_CONCURRENCY", DEFAULT_ANIMATION_CONCURRENCY)
        )
        self.f13 = PriorityLane(
            "f13",
            max_concurrency=f13_concurrency,
            min_interval_s=f13_min_interval_s,
        )
        self.tts = PriorityLane(
            "tts",
            max_concurrency=tts_concurrency,
            min_interval_s=0.0,
        )
        self.animation = PriorityLane(
            "animation",
            max_concurrency=anim_conc,
            min_interval_s=0.0,
        )
        self.sandbox = PriorityLane(
            "sandbox",
            max_concurrency=sandbox_concurrency,
            min_interval_s=0.0,
        )

    def snapshot(self) -> dict[str, dict[str, Any]]:
        """Return JSON-serializable utilization & timing metrics across all lanes."""
        return {
            "f13": self.f13.stats().to_dict(),
            "tts": self.tts.stats().to_dict(),
            "animation": self.animation.stats().to_dict(),
            "sandbox": self.sandbox.stats().to_dict(),
        }
