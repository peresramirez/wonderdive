"""Async Tavily client (`search` + `extract`) with domain hygiene, text cleaning, timeouts, per-lesson cache, and credit logs.

Server-only: TAVILY_API_KEY comes from `.env` / environment and is never included in errors, logs, or repr.
"""
from __future__ import annotations

import dataclasses
import json
import logging
import math
import os
import time
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

import httpx

from .cache import LESSON_CACHE, LessonResearchCache
from .clean import (
    DEFAULT_DENY_DOMAINS,
    DEFAULT_PREFERRED_DOMAINS,
    MAX_EXTRACT_CHARS,
    MAX_SNIPPET_CHARS,
    MAX_TITLE_CHARS,
    clean_web_text,
    domain_preference_boost,
    domain_tier,
    extract_domain,
    has_prompt_injection,
    is_domain_allowed,
    normalize_url,
)

logger = logging.getLogger("app.services.tavily")

DEFAULT_BASE_URL = "https://api.tavily.com"
DEFAULT_TIMEOUT_S = 12.0
MAX_QUERY_CHARS = 400
MAX_RESULTS_LIMIT = 20
MAX_EXTRACT_URLS = 20

SearchDepth = Literal["ultra-fast", "fast", "basic", "advanced"]
SearchTopic = Literal["general", "news", "finance"]
ExtractDepth = Literal["basic", "advanced"]

SEARCH_DEPTHS: frozenset[str] = frozenset({"ultra-fast", "fast", "basic", "advanced"})
SEARCH_TOPICS: frozenset[str] = frozenset({"general", "news", "finance"})
EXTRACT_DEPTHS: frozenset[str] = frozenset({"basic", "advanced"})

_STATUS_CODES: dict[int, str] = {
    400: "invalid_request",
    401: "invalid_api_key",
    403: "forbidden",
    404: "not_found",
    422: "invalid_request",
    429: "rate_limit_exceeded",
    432: "quota_exceeded",
    433: "quota_exceeded",
    500: "tavily_server_error",
    502: "bad_gateway",
    503: "service_unavailable",
    504: "timeout",
}


class TavilyError(Exception):
    """Structured error from Tavily or researcher calls; never contains API keys."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status: int | None = None,
        ms: int | None = None,
        retry_after: float | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.ms = ms
        self.retry_after = retry_after

    def __repr__(self) -> str:
        return f"TavilyError(code={self.code!r}, status={self.status}, ms={self.ms}, message={self.message!r})"


@dataclass(frozen=True)
class SourceItem:
    """Cleaned search hit (`url`, `title`, `snippet`) plus ranking metadata."""

    url: str
    title: str
    snippet: str
    score: float = 0.0
    tier: int = 0

    def to_dict(self) -> dict[str, str]:
        return {"url": self.url, "title": self.title, "snippet": self.snippet}

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)


@dataclass(frozen=True)
class SearchResponse:
    query: str
    results: list[SourceItem] = field(default_factory=list)
    credits: float = 0.0
    ms: int = 0
    cached: bool = False

    def __repr__(self) -> str:
        return (
            f"SearchResponse(results={len(self.results)}, credits={self.credits:g}, "
            f"cached={self.cached}, ms={self.ms})"
        )


@dataclass(frozen=True)
class ExtractItem:
    url: str
    content: str
    chars: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {"url": self.url, "content": self.content, "chars": self.chars}

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)


@dataclass(frozen=True)
class ExtractResponse:
    results: list[ExtractItem] = field(default_factory=list)
    failed_urls: list[str] = field(default_factory=list)
    credits: float = 0.0
    ms: int = 0
    cached: bool = False

    def __repr__(self) -> str:
        return (
            f"ExtractResponse(results={len(self.results)}, failed={len(self.failed_urls)}, "
            f"credits={self.credits:g}, cached={self.cached}, ms={self.ms})"
        )


def _ms(t0: float) -> int:
    return round((time.perf_counter() - t0) * 1000)


def _scrub(text: str, *secrets: str | None) -> str:
    out = text
    for s in secrets:
        if s:
            out = out.replace(s, "***")
    return out


class TavilyClient:
    """Async Tavily client for `/search` and `/extract`."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        lesson_id: str | None = None,
        cache: LessonResearchCache | None = None,
        enable_cache: bool = True,
        allow_domains: Iterable[str] | None = None,
        deny_domains: Iterable[str] | None = None,
        preferred_domains: Iterable[str] = DEFAULT_PREFERRED_DOMAINS,
        max_chars_per_source: int = MAX_EXTRACT_CHARS,
        max_snippet_chars: int = MAX_SNIPPET_CHARS,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        key = (api_key or os.environ.get("TAVILY_API_KEY") or "").strip()
        if not key:
            raise TavilyError("missing_api_key", "TAVILY_API_KEY is not set (put it in .env; never in code).")
        self._key = key
        self.base_url = (base_url or os.environ.get("TAVILY_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.timeout_s = float(timeout_s)
        self.lesson_id = lesson_id
        self._instance_bucket = f"_client:{id(self)}"
        self._cache = cache if cache is not None else LESSON_CACHE
        self.enable_cache = enable_cache
        self.allow_domains = tuple(allow_domains) if allow_domains is not None else None
        self.deny_domains = frozenset(deny_domains) if deny_domains is not None else DEFAULT_DENY_DOMAINS
        self.preferred_domains = frozenset(preferred_domains)
        self.max_chars_per_source = max_chars_per_source
        self.max_snippet_chars = max_snippet_chars
        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(self.timeout_s, connect=min(5.0, self.timeout_s)),
            transport=transport,
            headers={"Content-Type": "application/json"},
        )

    def __repr__(self) -> str:
        return f"TavilyClient(base_url={self.base_url!r}, timeout_s={self.timeout_s})"

    async def __aenter__(self) -> "TavilyClient":
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    def _effective_bucket(self, lesson_id: str | None) -> str | None:
        if not self.enable_cache:
            return None
        return lesson_id or self.lesson_id or self._instance_bucket

    async def _post(self, path: str, body: dict[str, Any], *, timeout_s: float | None = None) -> tuple[dict[str, Any], int]:
        eff_timeout = self.timeout_s if timeout_s is None else float(timeout_s)
        t0 = time.perf_counter()
        try:
            res = await self._http.post(
                f"{self.base_url}{path}",
                json=body,
                headers={"Authorization": f"Bearer {self._key}"},
                timeout=httpx.Timeout(eff_timeout, connect=min(5.0, eff_timeout)),
            )
        except httpx.TimeoutException:
            raise TavilyError("timeout", f"Tavily {path} timed out after {eff_timeout:.1f}s.", status=504, ms=_ms(t0)) from None
        except httpx.HTTPError:
            raise TavilyError("network_error", f"Could not reach Tavily {path}.", status=502, ms=_ms(t0)) from None
        ms = _ms(t0)

        try:
            data = res.json()
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}

        if res.status_code >= 400:
            detail = data.get("detail")
            err_msg = ""
            if isinstance(detail, dict):
                err_msg = str(detail.get("error") or detail.get("message") or "")
            elif isinstance(detail, str):
                err_msg = detail
            elif isinstance(data.get("error"), str):
                err_msg = data["error"]
            elif isinstance(data.get("message"), str):
                err_msg = data["message"]
            code = _STATUS_CODES.get(res.status_code, "tavily_error")
            msg = _scrub(err_msg or f"Tavily answered {res.status_code}.", self._key)[:300]
            retry_after: float | None = None
            if res.status_code == 429:
                try:
                    retry_after = float(res.headers.get("retry-after", "1"))
                except ValueError:
                    retry_after = 1.0
            raise TavilyError(code, msg, status=res.status_code, ms=ms, retry_after=retry_after)

        return data, ms

    async def search(
        self,
        query: str,
        depth: SearchDepth = "basic",
        max_results: int = 5,
        topic: SearchTopic = "general",
        *,
        lesson_id: str | None = None,
        timeout_s: float | None = None,
        allow_domains: Iterable[str] | None = None,
        deny_domains: Iterable[str] | None = None,
        max_snippet_chars: int | None = None,
    ) -> SearchResponse:
        """Search Tavily and return cleaned, domain-filtered, educationally-ranked sources."""
        if not isinstance(query, str) or not query.strip():
            raise TavilyError("invalid_request", '"query" must be a non-empty string.', status=400)
        clean_q = clean_web_text(query, max_chars=MAX_QUERY_CHARS, strip_injections=False)
        if not clean_q:
            raise TavilyError("invalid_request", '"query" must contain printable text.', status=400)
        if depth not in SEARCH_DEPTHS:
            raise TavilyError("invalid_request", f'"depth" must be one of {sorted(SEARCH_DEPTHS)}, not {depth!r}.', status=400)
        if not isinstance(max_results, int) or isinstance(max_results, bool) or not (1 <= max_results <= MAX_RESULTS_LIMIT):
            raise TavilyError("invalid_request", f'"max_results" must be an integer 1..{MAX_RESULTS_LIMIT}.', status=400)
        if topic not in SEARCH_TOPICS:
            raise TavilyError("invalid_request", f'"topic" must be one of {sorted(SEARCH_TOPICS)}, not {topic!r}.', status=400)

        eff_allow = tuple(allow_domains) if allow_domains is not None else self.allow_domains
        eff_deny = frozenset(deny_domains) if deny_domains is not None else self.deny_domains
        eff_snippet_chars = self.max_snippet_chars if max_snippet_chars is None else max_snippet_chars
        eff_lesson = lesson_id or self.lesson_id
        bucket = self._effective_bucket(lesson_id)
        cache_key = json.dumps(
            {
                "q": clean_q.lower(),
                "depth": depth,
                "max": max_results,
                "topic": topic,
                "allow": sorted(eff_allow) if eff_allow else None,
                "deny": sorted(eff_deny),
                "cap": eff_snippet_chars,
            },
            sort_keys=True,
        )
        cached_val = self._cache.get(bucket, "search", cache_key)
        if isinstance(cached_val, SearchResponse):
            hit = dataclasses.replace(cached_val, credits=0.0, ms=0, cached=True)
            total_c = self._cache.get_credits(eff_lesson)
            logger.info(
                "tavily.search lesson_id=%s depth=%s topic=%s results=%d credits=0 total_credits=%g cached=True ms=0",
                eff_lesson or "-",
                depth,
                topic,
                len(hit.results),
                total_c,
            )
            return hit

        body: dict[str, Any] = {
            "query": clean_q,
            "search_depth": depth,
            "max_results": max_results,
            "topic": topic,
            "include_answer": False,
            "include_raw_content": False,
            "include_usage": True,
        }
        if eff_allow:
            body["include_domains"] = list(eff_allow)[:300]
        if eff_deny:
            body["exclude_domains"] = sorted(eff_deny)[:150]

        data, ms = await self._post("/search", body, timeout_s=timeout_s)
        raw_results = data.get("results") if isinstance(data.get("results"), list) else []

        clean_candidates: list[tuple[float, int, SourceItem]] = []
        injected_fallbacks: list[tuple[float, int, SourceItem]] = []
        seen_urls: set[str] = set()

        for item in raw_results:
            if not isinstance(item, dict):
                continue
            raw_url = str(item.get("url") or "")
            if not is_domain_allowed(raw_url, allow_domains=eff_allow, deny_domains=eff_deny):
                continue
            norm_url = normalize_url(raw_url)
            if not norm_url or norm_url in seen_urls:
                continue
            seen_urls.add(norm_url)

            raw_title = str(item.get("title") or "")
            raw_snippet = str(item.get("content") or item.get("snippet") or "")
            had_injection = has_prompt_injection(raw_title) or has_prompt_injection(raw_snippet)

            title = clean_web_text(raw_title, max_chars=MAX_TITLE_CHARS, strip_injections=True)
            snippet = clean_web_text(raw_snippet, max_chars=eff_snippet_chars, strip_injections=True)
            if not snippet and not title:
                continue
            if not title:
                title = extract_domain(norm_url)

            try:
                base_score = float(item.get("score") or 0.0)
            except (TypeError, ValueError):
                base_score = 0.0
            tier = domain_tier(norm_url, preferred_domains=self.preferred_domains)
            ranked_score = round(base_score + domain_preference_boost(norm_url, preferred_domains=self.preferred_domains), 4)
            source = SourceItem(url=norm_url, title=title, snippet=snippet, score=ranked_score, tier=tier)

            if had_injection:
                logger.warning("tavily.quarantined_source kind=search domain=%s", extract_domain(norm_url))
                if snippet:
                    injected_fallbacks.append((ranked_score, tier, source))
            else:
                clean_candidates.append((ranked_score, tier, source))

        chosen = clean_candidates if clean_candidates else injected_fallbacks
        chosen.sort(key=lambda t: (t[0], t[1]), reverse=True)
        items = [t[2] for t in chosen]

        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        raw_credits = usage.get("credits")
        if isinstance(raw_credits, (int, float)):
            credits = float(raw_credits)
        else:
            credits = 2.0 if depth == "advanced" else 1.0

        total_credits = self._cache.record_credits(eff_lesson, credits)
        resp = SearchResponse(query=clean_q, results=items, credits=credits, ms=ms, cached=False)
        self._cache.set(bucket, "search", cache_key, resp)
        logger.info(
            "tavily.search lesson_id=%s depth=%s topic=%s results=%d credits=%g total_credits=%g cached=False ms=%d",
            eff_lesson or "-",
            depth,
            topic,
            len(items),
            credits,
            total_credits,
            ms,
        )
        return resp

    async def extract(
        self,
        urls: str | Sequence[str],
        *,
        extract_depth: ExtractDepth = "basic",
        lesson_id: str | None = None,
        timeout_s: float | None = None,
        allow_domains: Iterable[str] | None = None,
        deny_domains: Iterable[str] | None = None,
        max_chars_per_source: int | None = None,
    ) -> ExtractResponse:
        """Extract and clean page text for 1..20 URLs with domain filtering and length caps."""
        if isinstance(urls, str):
            raw_list = [urls]
        elif isinstance(urls, Sequence):
            raw_list = list(urls)
        else:
            raise TavilyError("invalid_request", '"urls" must be a URL string or sequence of URLs.', status=400)

        if not raw_list:
            raise TavilyError("invalid_request", '"urls" must not be empty.', status=400)
        if len(raw_list) > MAX_EXTRACT_URLS:
            raise TavilyError("invalid_request", f'"urls" accepts at most {MAX_EXTRACT_URLS} URLs.', status=400)
        if extract_depth not in EXTRACT_DEPTHS:
            raise TavilyError(
                "invalid_request",
                f'"extract_depth" must be one of {sorted(EXTRACT_DEPTHS)}, not {extract_depth!r}.',
                status=400,
            )

        eff_allow = tuple(allow_domains) if allow_domains is not None else self.allow_domains
        eff_deny = frozenset(deny_domains) if deny_domains is not None else self.deny_domains
        eff_max_chars = self.max_chars_per_source if max_chars_per_source is None else max_chars_per_source
        eff_lesson = lesson_id or self.lesson_id
        bucket = self._effective_bucket(lesson_id)

        allowed_urls: list[str] = []
        blocked_urls: list[str] = []
        seen: set[str] = set()
        for u in raw_list:
            if not isinstance(u, str) or not is_domain_allowed(u, allow_domains=eff_allow, deny_domains=eff_deny):
                blocked_urls.append(str(u))
                continue
            norm = normalize_url(u)
            if not norm:
                blocked_urls.append(u)
                continue
            if norm not in seen:
                seen.add(norm)
                allowed_urls.append(norm)

        if not allowed_urls:
            return ExtractResponse(results=[], failed_urls=blocked_urls, credits=0.0, ms=0, cached=False)

        cache_key = json.dumps(
            {"urls": allowed_urls, "depth": extract_depth, "cap": eff_max_chars},
            sort_keys=True,
        )
        cached_val = self._cache.get(bucket, "extract", cache_key)
        if isinstance(cached_val, ExtractResponse):
            hit = dataclasses.replace(cached_val, credits=0.0, ms=0, cached=True)
            total_c = self._cache.get_credits(eff_lesson)
            logger.info(
                "tavily.extract lesson_id=%s requested=%d extracted=%d credits=0 total_credits=%g cached=True ms=0",
                eff_lesson or "-",
                len(allowed_urls),
                len(hit.results),
                total_c,
            )
            return hit

        body: dict[str, Any] = {
            "urls": allowed_urls,
            "extract_depth": extract_depth,
            "include_images": False,
            "include_usage": True,
        }
        data, ms = await self._post("/extract", body, timeout_s=timeout_s)
        raw_results = data.get("results") if isinstance(data.get("results"), list) else []
        raw_failed = data.get("failed_results") if isinstance(data.get("failed_results"), list) else []

        clean_items: list[ExtractItem] = []
        injected_items: list[ExtractItem] = []
        for entry in raw_results:
            if not isinstance(entry, dict):
                continue
            raw_url = str(entry.get("url") or "")
            if not is_domain_allowed(raw_url, allow_domains=eff_allow, deny_domains=eff_deny):
                continue
            norm_url = normalize_url(raw_url)
            if not norm_url:
                continue
            raw_body = str(entry.get("raw_content") or entry.get("content") or "")
            had_inj = has_prompt_injection(raw_body)
            cleaned = clean_web_text(raw_body, max_chars=eff_max_chars, strip_injections=True)
            if not cleaned:
                continue
            item = ExtractItem(url=norm_url, content=cleaned, chars=len(cleaned))
            if had_inj:
                logger.warning("tavily.quarantined_source kind=extract domain=%s", extract_domain(norm_url))
                injected_items.append(item)
            else:
                clean_items.append(item)

        items = clean_items if clean_items else injected_items
        failed_urls = list(blocked_urls)
        for f_entry in raw_failed:
            if isinstance(f_entry, dict) and f_entry.get("url"):
                failed_urls.append(str(f_entry["url"]))
            elif isinstance(f_entry, str):
                failed_urls.append(f_entry)

        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        raw_credits = usage.get("credits")
        if isinstance(raw_credits, (int, float)):
            credits = float(raw_credits)
        elif raw_results:
            rate = 2.0 if extract_depth == "advanced" else 1.0
            credits = float(math.ceil(len(raw_results) / 5) * rate)
        else:
            credits = 0.0

        total_credits = self._cache.record_credits(eff_lesson, credits)
        resp = ExtractResponse(results=items, failed_urls=failed_urls, credits=credits, ms=ms, cached=False)
        self._cache.set(bucket, "extract", cache_key, resp)
        logger.info(
            "tavily.extract lesson_id=%s requested=%d extracted=%d credits=%g total_credits=%g cached=False ms=%d",
            eff_lesson or "-",
            len(allowed_urls),
            len(items),
            credits,
            total_credits,
            ms,
        )
        return resp
