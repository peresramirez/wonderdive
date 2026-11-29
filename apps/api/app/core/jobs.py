"""Shared asyncio background-job runner with per-stage timings (`submit(name, coro)`)."""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections import OrderedDict
from collections.abc import Coroutine
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Generic, Literal, TypeVar

from app.core.config import redact_secrets

logger = logging.getLogger("app.jobs")

JobStatus = Literal["queued", "running", "completed", "failed", "cancelled"]
T = TypeVar("T")

_current_job_ctx: ContextVar["Job[Any] | None"] = ContextVar("current_job", default=None)
_MAX_COMPLETED_JOBS = 1000


class _StageTimer:
    """Sync + async context manager that records elapsed milliseconds on a Job."""

    def __init__(self, job: "Job[Any] | None", stage_name: str) -> None:
        self._job = job
        self._stage_name = stage_name
        self._t0 = 0.0

    def __enter__(self) -> "_StageTimer":
        self._t0 = time.perf_counter()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        ms = round((time.perf_counter() - self._t0) * 1000)
        if self._job is not None:
            self._job.record_stage(self._stage_name, ms)

    async def __aenter__(self) -> "_StageTimer":
        return self.__enter__()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.__exit__(exc_type, exc, tb)


@dataclass
class Job(Generic[T]):
    """In-memory handle for a background asyncio task and its stage timings."""

    id: str
    name: str
    status: JobStatus = "queued"
    timings: dict[str, int] = field(default_factory=dict)
    duration_ms: int | None = None
    result: T | None = None
    error: str | None = None
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    started_at: datetime | None = None
    finished_at: datetime | None = None
    owner_user_id: str | None = None
    private_overlay: bool = False
    _task: asyncio.Task[T] | None = field(default=None, repr=False)

    def stage(self, stage_name: str) -> _StageTimer:
        """Context manager (`with` or `async with`) recording `stage_name` duration in ms."""
        return _StageTimer(self, stage_name)

    def record_stage(self, stage_name: str, ms: int) -> None:
        """Record or accumulate milliseconds spent in `stage_name`."""
        self.timings[stage_name] = self.timings.get(stage_name, 0) + max(0, int(ms))

    async def wait(self) -> T:
        """Await completion of the underlying asyncio task (re-raises on failure)."""
        if self._task is None:
            raise RuntimeError(f"Job {self.id} has no scheduled task.")
        return await self._task

    def cancel(self) -> bool:
        """Request cancellation of the underlying asyncio task."""
        if self._task is not None and not self._task.done():
            return self._task.cancel()
        return False

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "status": self.status,
            "timings": dict(self.timings),
            "duration_ms": self.duration_ms,
            "error": self.error,
            "created_at": self.created_at.isoformat(),
            "started_at": self.started_at.isoformat() if self.started_at else None,
            "finished_at": self.finished_at.isoformat() if self.finished_at else None,
        }


class JobRunner:
    """Small asyncio background-job runner shared by all job modules."""

    def __init__(self, *, max_completed: int = _MAX_COMPLETED_JOBS) -> None:
        self._max_completed = max_completed
        self._jobs: OrderedDict[str, Job[Any]] = OrderedDict()

    def submit(
        self,
        name: str,
        coro: Coroutine[Any, Any, T],
        *,
        job_id: str | None = None,
        owner_user_id: str | None = None,
        private_overlay: bool = False,
    ) -> Job[T]:
        """Schedule `coro` as a tracked asyncio task and return its `Job` handle immediately."""
        jid = job_id or str(uuid.uuid4())
        clean_owner = (owner_user_id or "").strip() or None
        job: Job[T] = Job(
            id=jid,
            name=name,
            status="queued",
            owner_user_id=clean_owner,
            private_overlay=bool(private_overlay),
        )
        self._jobs[jid] = job
        self._prune_completed()

        async def _runner() -> T:
            token = _current_job_ctx.set(job)
            t0 = time.perf_counter()
            job.status = "running"
            job.started_at = datetime.now(UTC)
            try:
                res = await coro
                job.result = res
                job.status = "completed"
                return res
            except asyncio.CancelledError:
                job.status = "cancelled"
                raise
            except Exception as exc:
                safe_err = redact_secrets(str(exc)) or type(exc).__name__
                job.error = safe_err
                job.status = "failed"
                logger.error("Background job %s (%s) failed: %s", job.id, job.name, safe_err)
                raise
            finally:
                job.duration_ms = round((time.perf_counter() - t0) * 1000)
                job.finished_at = datetime.now(UTC)
                _current_job_ctx.reset(token)

        task = asyncio.create_task(_runner(), name=f"job:{name}:{jid}")
        task.add_done_callback(_consume_task_exception)
        job._task = task
        return job

    def get(self, job_id: str) -> Job[Any] | None:
        return self._jobs.get(job_id)

    def list(self) -> list[Job[Any]]:
        return list(self._jobs.values())

    async def shutdown(self) -> None:
        """Cancel and await any still-running tasks during app shutdown."""
        pending: list[asyncio.Task[Any]] = []
        for job in self._jobs.values():
            if job._task is not None and not job._task.done():
                job._task.cancel()
                pending.append(job._task)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    def clear(self) -> None:
        self._jobs.clear()

    def _prune_completed(self) -> None:
        if len(self._jobs) <= self._max_completed:
            return
        finished_ids = [
            jid
            for jid, j in self._jobs.items()
            if j.status in ("completed", "failed", "cancelled")
        ]
        excess = len(self._jobs) - self._max_completed
        for jid in finished_ids[:excess]:
            self._jobs.pop(jid, None)


def _consume_task_exception(task: asyncio.Task[Any]) -> None:
    """Prevent 'Task exception was never retrieved' warnings on fire-and-forget jobs."""
    if task.cancelled():
        return
    try:
        task.exception()
    except Exception:
        pass


job_runner = JobRunner()


def submit(
    name: str,
    coro: Coroutine[Any, Any, T],
    *,
    job_id: str | None = None,
    owner_user_id: str | None = None,
    private_overlay: bool = False,
) -> Job[T]:
    """Submit a background coroutine to the shared runner."""
    return job_runner.submit(
        name,
        coro,
        job_id=job_id,
        owner_user_id=owner_user_id,
        private_overlay=private_overlay,
    )


def get_job(job_id: str) -> Job[Any] | None:
    """Look up a job by ID on the shared runner."""
    return job_runner.get(job_id)


def list_jobs() -> list[Job[Any]]:
    """List tracked jobs on the shared runner."""
    return job_runner.list()


def current_job() -> Job[Any] | None:
    """Return the `Job` currently executing in this async context, if any."""
    return _current_job_ctx.get()


def stage(stage_name: str) -> _StageTimer:
    """Record per-stage timing on the currently executing background job."""
    return _StageTimer(current_job(), stage_name)


def record_stage(stage_name: str, ms: int) -> None:
    """Manually record `ms` for `stage_name` on the currently executing job."""
    job = current_job()
    if job is not None:
        job.record_stage(stage_name, ms)
