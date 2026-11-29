"""Bounded per-lesson cache and credit accounting for Tavily calls."""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from typing import Any

DEFAULT_MAX_LESSONS = 128
DEFAULT_MAX_ENTRIES_PER_LESSON = 128
DEFAULT_TTL_S = 3600.0


class LessonResearchCache:
    """Thread-safe bounded cache isolated per `lesson_id`, plus per-lesson Tavily credit tracking."""

    def __init__(
        self,
        *,
        max_lessons: int = DEFAULT_MAX_LESSONS,
        max_entries_per_lesson: int = DEFAULT_MAX_ENTRIES_PER_LESSON,
        ttl_s: float = DEFAULT_TTL_S,
    ) -> None:
        self.max_lessons = max_lessons
        self.max_entries_per_lesson = max_entries_per_lesson
        self.ttl_s = ttl_s
        self._lock = threading.RLock()
        self._buckets: OrderedDict[str, OrderedDict[tuple[str, str], tuple[float, Any]]] = OrderedDict()
        self._credits_by_lesson: OrderedDict[str, float] = OrderedDict()
        self._total_credits: float = 0.0

    def _bucket(self, lesson_id: str) -> OrderedDict[tuple[str, str], tuple[float, Any]]:
        bucket = self._buckets.get(lesson_id)
        if bucket is not None:
            self._buckets.move_to_end(lesson_id)
            return bucket
        bucket = OrderedDict()
        self._buckets[lesson_id] = bucket
        while len(self._buckets) > self.max_lessons:
            self._buckets.popitem(last=False)
        return bucket

    def get(self, lesson_id: str | None, namespace: str, key: str) -> Any | None:
        if not lesson_id:
            return None
        now = time.monotonic()
        with self._lock:
            bucket = self._buckets.get(lesson_id)
            if bucket is None:
                return None
            entry = bucket.get((namespace, key))
            if entry is None:
                return None
            expires_at, value = entry
            if now >= expires_at:
                bucket.pop((namespace, key), None)
                return None
            bucket.move_to_end((namespace, key))
            self._buckets.move_to_end(lesson_id)
            return value

    def set(self, lesson_id: str | None, namespace: str, key: str, value: Any) -> None:
        if not lesson_id:
            return
        expires_at = time.monotonic() + self.ttl_s
        with self._lock:
            bucket = self._bucket(lesson_id)
            bucket[(namespace, key)] = (expires_at, value)
            bucket.move_to_end((namespace, key))
            while len(bucket) > self.max_entries_per_lesson:
                bucket.popitem(last=False)

    def record_credits(self, lesson_id: str | None, credits: float) -> float:
        """Add `credits` used and return cumulative credits for `lesson_id` (or process total if None)."""
        c = max(0.0, float(credits))
        with self._lock:
            self._total_credits = round(self._total_credits + c, 4)
            if not lesson_id or lesson_id.startswith("_client:"):
                return self._total_credits
            prev = self._credits_by_lesson.get(lesson_id, 0.0)
            updated = round(prev + c, 4)
            self._credits_by_lesson[lesson_id] = updated
            self._credits_by_lesson.move_to_end(lesson_id)
            while len(self._credits_by_lesson) > self.max_lessons * 2:
                self._credits_by_lesson.popitem(last=False)
            return updated

    def get_credits(self, lesson_id: str | None = None) -> float:
        with self._lock:
            if lesson_id is None:
                return self._total_credits
            return self._credits_by_lesson.get(lesson_id, 0.0)

    def clear(self, lesson_id: str | None = None) -> None:
        with self._lock:
            if lesson_id is None:
                self._buckets.clear()
                self._credits_by_lesson.clear()
                self._total_credits = 0.0
            else:
                self._buckets.pop(lesson_id, None)
                self._credits_by_lesson.pop(lesson_id, None)


LESSON_CACHE = LessonResearchCache()


def get_lesson_credits(lesson_id: str | None = None) -> float:
    """Return Tavily credits consumed for `lesson_id` (or total across all calls if `lesson_id` is None)."""
    return LESSON_CACHE.get_credits(lesson_id)


def clear_lesson_cache(lesson_id: str | None = None) -> None:
    """Clear cached Tavily results (for one lesson or all lessons)."""
    LESSON_CACHE.clear(lesson_id)
