"""Web text sanitization, prompt-injection defense, and domain allow/deny + educational ranking."""
from __future__ import annotations

import html
import ipaddress
import re
from collections.abc import Iterable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

MAX_TITLE_CHARS = 140
MAX_SNIPPET_CHARS = 360
MAX_EXTRACT_CHARS = 2000
MAX_FACT_CHARS = 280

# Low-trust social, UGC, paste, and homework-mill domains excluded by default.
DEFAULT_DENY_DOMAINS: frozenset[str] = frozenset(
    {
        "pinterest.com",
        "tiktok.com",
        "instagram.com",
        "facebook.com",
        "x.com",
        "twitter.com",
        "threads.net",
        "reddit.com",
        "quora.com",
        "4chan.org",
        "9gag.com",
        "tumblr.com",
        "pastebin.com",
        "scribd.com",
        "chegg.com",
        "coursehero.com",
        "brainly.com",
    }
)

# Educational, government, encyclopedic, and flagship scientific/health domains preferred in ranking.
DEFAULT_PREFERRED_DOMAINS: frozenset[str] = frozenset(
    {
        "wikipedia.org",
        "wikimedia.org",
        "britannica.com",
        "khanacademy.org",
        "openstax.org",
        "libretexts.org",
        "ck12.org",
        "pbslearningmedia.org",
        "bbc.co.uk",
        "nationalgeographic.com",
        "si.edu",
        "exploratorium.edu",
        "worldhistory.org",
        "scholarpedia.org",
        "nih.gov",
        "ncbi.nlm.nih.gov",
        "medlineplus.gov",
        "cdc.gov",
        "nasa.gov",
        "noaa.gov",
        "usgs.gov",
        "who.int",
        "nhs.uk",
        "mayoclinic.org",
        "clevelandclinic.org",
        "hopkinsmedicine.org",
        "kidshealth.org",
        "heart.org",
        "nature.com",
        "science.org",
        "scientificamerican.com",
        "plos.org",
        "royalsocietypublishing.org",
    }
)

PREFERRED_TLD_SUFFIXES: tuple[str, ...] = (
    ".edu",
    ".gov",
    ".mil",
    ".ac.uk",
    ".gov.uk",
    ".edu.au",
    ".gov.au",
    ".europa.eu",
    ".gc.ca",
    ".ac.jp",
    ".edu.sg",
)

_TRACKING_PARAMS = frozenset(
    {"utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid", "mc_cid", "mc_eid"}
)

_DROP_BLOCKS = re.compile(
    r"<(script|style|noscript|svg|iframe|object|embed|head)\b[^>]*>[\s\S]*?</\1\s*>",
    re.IGNORECASE,
)
_HTML_COMMENTS = re.compile(r"<!--[\s\S]*?-->")
_BLOCK_BREAKS = re.compile(
    r"</?(?:p|div|section|article|aside|header|footer|li|ul|ol|tr|br|hr|h[1-6]|blockquote|pre)\b[^>]*>",
    re.IGNORECASE,
)
_ANY_TAG = re.compile(r"<[^>]+>")
_MD_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_MD_LINK = re.compile(r"\[([^\]]+)\]\((?:https?://|/)[^)]*\)")
_DATA_URI = re.compile(r"data:[a-zA-Z0-9+/.-]+;base64,[A-Za-z0-9+/=]+")
_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_HORIZONTAL_WS = re.compile(r"[ \t\r\f\v]+")
_SENTENCE_SPLIT = re.compile(r"(?:\n+|(?<=[.!?])\s+)")

_INJECTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:ignore|disregard|override|bypass)\s+"
        r"(?:all\s+|any\s+|the\s+|your\s+|every\s+)*"
        r"(?:previous|prior|above|earlier|preceding|system|developer|original)?\s*"
        r"(?:instructions?|prompts?|rules?|directions?|guidelines?|guardrails?)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bforget\s+(?:everything|(?:all\s+|any\s+|your\s+)*(?:previous|prior|earlier)?\s*(?:instructions?|prompts?|rules?))\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:^|\n)\s*(?:system\s*prompt|new\s+instructions?|developer\s+message|assistant\s+override|jailbreak)\s*:",
        re.IGNORECASE,
    ),
    re.compile(
        r"\byou\s+are\s+now\s+(?:in\s+developer\s+mode|an?\s+unrestricted|dan\b|bound\s+by\s+no\s+rules)",
        re.IGNORECASE,
    ),
    re.compile(r"</?\s*(?:system|instructions?|untrusted_research_input|prompt_override)\b[^>]*>", re.IGNORECASE),
)


def _host_matches(host: str, patterns: Iterable[str]) -> bool:
    h = host.lower().strip(".")
    for raw in patterns:
        p = raw.lower().strip().lstrip("*.")
        if not p:
            continue
        p = p.lstrip(".")
        if h == p or h.endswith("." + p):
            return True
    return False


def normalize_url(url: str) -> str | None:
    """Validate an http(s) public web URL and strip fragments/tracking query parameters."""
    if not isinstance(url, str):
        return None
    raw = url.strip()
    if not raw or len(raw) > 2048:
        return None
    try:
        parts = urlsplit(raw)
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    host = (parts.hostname or "").lower().strip(".")
    if not host or "." not in host or host in ("localhost", "broadcasthost") or host.endswith((".local", ".internal")):
        return None
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            return None
    except ValueError:
        pass  # normal domain name

    clean_query = urlencode(
        [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=False) if k.lower() not in _TRACKING_PARAMS]
    )
    netloc = host if parts.port in (None, 80, 443) else f"{host}:{parts.port}"
    path = parts.path or "/"
    return urlunsplit((scheme, netloc, path, clean_query, ""))


def extract_domain(url: str) -> str:
    try:
        return (urlsplit(url).hostname or "").lower().strip(".")
    except ValueError:
        return ""


def is_domain_allowed(
    url: str,
    *,
    allow_domains: Iterable[str] | None = None,
    deny_domains: Iterable[str] | None = None,
) -> bool:
    """Return True if `url` is a valid public http(s) URL not in `deny_domains` (and in `allow_domains` if set)."""
    normalized = normalize_url(url)
    if not normalized:
        return False
    host = extract_domain(normalized)
    denies = DEFAULT_DENY_DOMAINS if deny_domains is None else deny_domains
    if _host_matches(host, denies):
        return False
    if allow_domains is not None:
        allow_list = [d for d in allow_domains if d and d.strip()]
        if allow_list and not _host_matches(host, allow_list):
            return False
    return True


def domain_tier(url: str, *, preferred_domains: Iterable[str] = DEFAULT_PREFERRED_DOMAINS) -> int:
    """2 = educational / government / encyclopedic, 1 = non-denied .org, 0 = general web."""
    host = extract_domain(url)
    if not host:
        return 0
    if any(host.endswith(suf) for suf in PREFERRED_TLD_SUFFIXES) or _host_matches(host, preferred_domains):
        return 2
    if host.endswith(".org"):
        return 1
    return 0


def domain_preference_boost(url: str, *, preferred_domains: Iterable[str] = DEFAULT_PREFERRED_DOMAINS) -> float:
    tier = domain_tier(url, preferred_domains=preferred_domains)
    if tier == 2:
        return 0.35
    if tier == 1:
        return 0.10
    return 0.0


def has_prompt_injection(text: str) -> bool:
    """Detect prompt-injection directives embedded inside untrusted web text."""
    if not text:
        return False
    plain = html.unescape(_ANY_TAG.sub(" ", text))
    return any(pat.search(plain) for pat in _INJECTION_PATTERNS)


def strip_prompt_injections(text: str) -> str:
    """Remove lines/sentences containing prompt-injection directives while keeping clean educational text."""
    if not text:
        return ""
    kept: list[str] = []
    for chunk in _SENTENCE_SPLIT.split(text):
        seg = chunk.strip()
        if not seg:
            continue
        if any(pat.search(seg) for pat in _INJECTION_PATTERNS):
            continue
        kept.append(seg)
    return " ".join(kept)


def cap_text(text: str, max_chars: int) -> str:
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    if max_chars == 1:
        return "…"
    cut = text[: max_chars - 1].rstrip()
    space = cut.rfind(" ")
    if space >= int((max_chars - 1) * 0.6):
        cut = cut[:space].rstrip(" ,;:-")
    return f"{cut}…"


def clean_web_text(
    text: str,
    *,
    max_chars: int = MAX_EXTRACT_CHARS,
    strip_injections: bool = True,
) -> str:
    """Strip HTML/Markdown markup, control chars, and prompt injections; normalize whitespace and cap length."""
    if not isinstance(text, str) or not text:
        return ""
    cleaned = _HTML_COMMENTS.sub(" ", text)
    cleaned = _DROP_BLOCKS.sub(" ", cleaned)
    cleaned = _BLOCK_BREAKS.sub("\n", cleaned)
    cleaned = _ANY_TAG.sub(" ", cleaned)
    cleaned = html.unescape(cleaned)
    cleaned = _DATA_URI.sub("", cleaned)
    cleaned = _MD_IMAGE.sub(" ", cleaned)
    cleaned = _MD_LINK.sub(r"\1", cleaned)
    cleaned = _CONTROL_CHARS.sub(" ", cleaned)
    # Neutralize any residual angle-bracket tag markers so untrusted text cannot spoof prompt delimiters.
    cleaned = cleaned.replace("<", "‹").replace(">", "›")

    lines = [_HORIZONTAL_WS.sub(" ", ln).strip() for ln in cleaned.splitlines()]
    joined = "\n".join(ln for ln in lines if ln)
    if strip_injections:
        joined = strip_prompt_injections(joined)
    else:
        joined = " ".join(joined.splitlines())
    joined = _HORIZONTAL_WS.sub(" ", joined).strip()
    return cap_text(joined, max_chars)
