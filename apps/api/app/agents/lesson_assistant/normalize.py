"""Linear-time transcript normalization for speech-to-text 'dive in' errors and ES/DE forms.

Untrusted learner transcripts are normalized strictly as DATA (never instructions) before
fast-path matching and before building the ADK user message envelope, which carries both the
raw transcript and an optional normalized hint.
"""
from __future__ import annotations

from dataclasses import dataclass
import re

from app.agents.lesson_assistant.schemas import MAX_QUESTION_CHARS

_WHITESPACE_RE = re.compile(r"\s+")
_EDGE_PUNCT_CHARS = " \t\r\n.,!?;:¿¡\"'()[]"

# Optional conversational filler prefixes (EN / ES / DE) stripped only to detect leading dive commands.
_LEADING_FILLERS: tuple[str, ...] = (
    "okay got it ",
    "ok got it ",
    "got it ",
    "alright ",
    "all right ",
    "please ",
    "okay ",
    "ok ",
    "hey ",
    "um ",
    "uh ",
    "can you ",
    "could you ",
    "can we ",
    "could we ",
    "would you ",
    "i want to ",
    "i'd like to ",
    "id like to ",
    "let me ",
    "let's ",
    "lets ",
    "por favor ",
    "oye ",
    "puedes ",
    "podemos ",
    "quiero ",
    "bitte ",
    "kannst du ",
    "können wir ",
    "koennen wir ",
    "lass uns ",
)

# English STT mishearings of "dive into <target>" (longest prefixes first, linear prefix check).
_EN_STT_DIVE_INTO_PREFIXES: tuple[tuple[str, str], ...] = (
    ("die in to ", "stt:die_in_to"),
    ("die into ", "stt:die_into"),
    ("die in ", "stt:die_in"),
    ("dying in to ", "stt:dying_in_to"),
    ("dying into ", "stt:dying_into"),
    ("dying to ", "stt:dying_to"),
    ("dying in ", "stt:dying_in"),
    ("dive inn to ", "stt:dive_inn_to"),
    ("dive inn into ", "stt:dive_inn_into"),
    ("dive inn ", "stt:dive_inn"),
    ("dive in to ", "stt:dive_in_to"),
    ("dive and to ", "stt:dive_and_to"),
    ("dive and into ", "stt:dive_and_into"),
    ("dive and ", "stt:dive_and"),
    ("diving in to ", "stt:diving_in_to"),
    ("diving into ", "stt:diving_into"),
    ("diving to ", "stt:diving_to"),
    ("diving in ", "stt:diving_in"),
    ("diving ", "stt:diving"),
    ("drive in to ", "stt:drive_in_to"),
    ("drive into ", "stt:drive_into"),
    ("drive in ", "stt:drive_in"),
    ("type in to ", "stt:type_in_to"),
    ("type into ", "stt:type_into"),
    ("type in ", "stt:type_in"),
    ("tie in to ", "stt:tie_in_to"),
    ("tie into ", "stt:tie_into"),
    ("tie in ", "stt:tie_in"),
)

# English STT mishearings of bare "dive in" (no target).
_EN_STT_BARE_DIVE: dict[str, str] = {
    "die in": "stt:die_in",
    "die in deeper": "stt:die_in",
    "die into": "stt:die_into",
    "dying": "stt:dying",
    "dying in": "stt:dying_in",
    "dive inn": "stt:dive_inn",
    "dive inn deeper": "stt:dive_inn",
    "diving": "stt:diving",
    "diving in": "stt:diving_in",
    "diving in deeper": "stt:diving_in",
    "drive in": "stt:drive_in",
    "drive in deeper": "stt:drive_in",
    "dive and": "stt:dive_and",
    "type in": "stt:type_in",
    "type into": "stt:type_into",
    "tie in": "stt:tie_in",
    "tie into": "stt:tie_into",
}

# Spanish dive-in / create-dive-in forms.
_ES_DIVE_INTO_PREFIXES: tuple[tuple[str, str], ...] = (
    ("sumérgete en ", "es:sumergete_en"),
    ("sumergete en ", "es:sumergete_en"),
    ("sumergirse en ", "es:sumergete_en"),
    ("sumérgeme en ", "es:sumergete_en"),
    ("sumergeme en ", "es:sumergete_en"),
    ("entra en ", "es:entra_en"),
    ("entrar en ", "es:entra_en"),
    ("métete en ", "es:metete_en"),
    ("metete en ", "es:metete_en"),
    ("profundiza en ", "es:profundiza_en"),
    ("bucea en ", "es:bucea_en"),
)

_ES_BARE_DIVE: dict[str, str] = {
    "sumérgete": "es:sumergete",
    "sumergete": "es:sumergete",
    "sumérgete más": "es:sumergete",
    "sumergete mas": "es:sumergete",
    "entra": "es:entra",
    "entra más": "es:entra",
    "entra mas": "es:entra",
    "profundiza": "es:profundiza",
    "bucea": "es:bucea",
}

_ES_CREATE_DIVE_PREFIXES: tuple[tuple[str, str], ...] = (
    ("crea un dive-in sobre ", "es:create_dive"),
    ("crea un dive in sobre ", "es:create_dive"),
    ("crea un dive-in de ", "es:create_dive"),
    ("crea un dive in de ", "es:create_dive"),
    ("crea un dive-in para ", "es:create_dive"),
    ("crea un dive in para ", "es:create_dive"),
    ("crea una inmersión sobre ", "es:create_dive"),
    ("crea una inmersion sobre ", "es:create_dive"),
    ("crea una inmersión de ", "es:create_dive"),
    ("crea una inmersion de ", "es:create_dive"),
    ("crea otro video sobre ", "es:create_dive"),
    ("crea otro vídeo sobre ", "es:create_dive"),
    ("crea un video sobre ", "es:create_dive"),
    ("crea un vídeo sobre ", "es:create_dive"),
    ("haz un dive-in sobre ", "es:create_dive"),
    ("haz un dive in sobre ", "es:create_dive"),
    ("haz un dive-in de ", "es:create_dive"),
    ("haz un dive in de ", "es:create_dive"),
    ("haz otro video sobre ", "es:create_dive"),
    ("haz un video sobre ", "es:create_dive"),
)

# German dive-in / create-dive-in forms.
_DE_DIVE_INTO_PREFIXES: tuple[tuple[str, str], ...] = (
    ("tauche ein in ", "de:tauche_ein_in"),
    ("tauch ein in ", "de:tauche_ein_in"),
    ("tauche tief ein in ", "de:tauche_ein_in"),
    ("tauche tiefer ein in ", "de:tauche_ein_in"),
    ("eintauchen in ", "de:eintauchen_in"),
    ("tauche in ", "de:tauche_in"),
    ("tauch in ", "de:tauche_in"),
    ("geh rein in ", "de:geh_rein_in"),
    ("gehe rein in ", "de:geh_rein_in"),
    ("geh in ", "de:geh_in"),
    ("gehe in ", "de:geh_in"),
    ("zoome rein in ", "de:zoom_in"),
    ("zoom rein in ", "de:zoom_in"),
    ("zoome in ", "de:zoom_in"),
)

_DE_BARE_DIVE: dict[str, str] = {
    "tauche ein": "de:tauche_ein",
    "tauch ein": "de:tauche_ein",
    "tauche tiefer ein": "de:tauche_ein",
    "tauch tiefer ein": "de:tauche_ein",
    "eintauchen": "de:eintauchen",
    "tiefer eintauchen": "de:eintauchen",
    "geh rein": "de:geh_rein",
}

_DE_CREATE_DIVE_PREFIXES: tuple[tuple[str, str], ...] = (
    ("erstelle ein dive-in über ", "de:create_dive"),
    ("erstelle ein dive-in ueber ", "de:create_dive"),
    ("erstelle ein dive in über ", "de:create_dive"),
    ("erstelle ein dive-in zu ", "de:create_dive"),
    ("erstelle ein dive-in für ", "de:create_dive"),
    ("erstelle ein dive-in fuer ", "de:create_dive"),
    ("erstelle einen dive-in über ", "de:create_dive"),
    ("erstelle einen dive-in zu ", "de:create_dive"),
    ("erstelle einen dive-in für ", "de:create_dive"),
    ("erstelle noch ein video über ", "de:create_dive"),
    ("erstelle noch ein video ueber ", "de:create_dive"),
    ("erstelle ein video über ", "de:create_dive"),
    ("erstelle ein video ueber ", "de:create_dive"),
    ("erstelle ein video zu ", "de:create_dive"),
    ("mach ein dive-in über ", "de:create_dive"),
    ("mach ein dive in über ", "de:create_dive"),
    ("mach ein dive-in zu ", "de:create_dive"),
    ("mach ein dive-in für ", "de:create_dive"),
    ("mach noch ein video über ", "de:create_dive"),
    ("mach ein video über ", "de:create_dive"),
    ("mach ein video zu ", "de:create_dive"),
)

_TRAILING_FILLERS: tuple[str, ...] = (
    " por favor",
    " bitte",
    " please",
    " right now",
    " now",
)

_BARE_DIVE_MODIFIERS: frozenset[str] = frozenset(
    {"deeper", "closer", "further", "in", "inside", "here", "please", "now"}
)


@dataclass(frozen=True)
class NormalizedTranscript:
    """Result of linear-time transcript normalization (untrusted data only)."""

    raw: str
    normalized: str
    hint: str | None = None
    matched_pattern: str | None = None
    language_hint: str | None = None

    @property
    def changed(self) -> bool:
        return self.matched_pattern is not None


def _strip_fillers(text: str) -> str:
    cleaned = _WHITESPACE_RE.sub(" ", text).strip(_EDGE_PUNCT_CHARS)
    for _ in range(4):
        lower = cleaned.lower()
        stripped = False
        for prefix in _LEADING_FILLERS:
            if lower.startswith(prefix) and len(cleaned) > len(prefix):
                rem = cleaned[len(prefix) :].lstrip()
                if rem:
                    cleaned = rem
                    stripped = True
                    break
        if not stripped:
            break

    for _ in range(2):
        lower = cleaned.lower()
        stripped = False
        for suffix in _TRAILING_FILLERS:
            if lower.endswith(suffix) and len(cleaned) > len(suffix):
                rem = cleaned[: -len(suffix)].rstrip()
                if rem:
                    cleaned = rem
                    stripped = True
                    break
        if not stripped:
            break

    return cleaned.strip(_EDGE_PUNCT_CHARS)


def _strip_leading_target_preposition(target: str) -> str:
    cleaned = target.strip(_EDGE_PUNCT_CHARS)
    lower = cleaned.lower()
    for prep in ("to ", "into ", "about ", "on "):
        if lower.startswith(prep) and len(cleaned) > len(prep):
            return cleaned[len(prep) :].strip()
    return cleaned


def normalize_transcript(raw_text: str) -> NormalizedTranscript:
    """Normalize common STT mishearings of 'dive in' and ES/DE dive phrases in O(n) time.

    Never raises, never mutates caller strings, and caps output at `MAX_QUESTION_CHARS`.
    """
    raw = (raw_text or "").strip()[:MAX_QUESTION_CHARS]
    if not raw:
        return NormalizedTranscript(raw="", normalized="")

    core = _strip_fillers(raw)
    if not core:
        return NormalizedTranscript(raw=raw, normalized=raw)

    lower = core.lower()

    # 1. Exact bare English STT mishearings ("die in", "dive inn", "drive in", "dive and", "type in")
    bare_en = _EN_STT_BARE_DIVE.get(lower)
    if bare_en is not None:
        return NormalizedTranscript(
            raw=raw,
            normalized="dive in",
            hint="dive in",
            matched_pattern=bare_en,
            language_hint="en",
        )

    # 2. English STT mishearings with a target ("die in to the magma chamber", "diving into lava tubes")
    for prefix, tag in _EN_STT_DIVE_INTO_PREFIXES:
        if lower.startswith(prefix):
            target = _strip_leading_target_preposition(core[len(prefix) :])
            if not target or target.lower() in _BARE_DIVE_MODIFIERS:
                return NormalizedTranscript(
                    raw=raw,
                    normalized="dive in",
                    hint="dive in",
                    matched_pattern=tag,
                    language_hint="en",
                )
            norm = f"dive into {target}"[:MAX_QUESTION_CHARS]
            return NormalizedTranscript(
                raw=raw,
                normalized=norm,
                hint=norm,
                matched_pattern=tag,
                language_hint="en",
            )

    # 3. Spanish create-dive-in / dive-into / bare dive-in
    for prefix, tag in _ES_CREATE_DIVE_PREFIXES:
        if lower.startswith(prefix):
            target = core[len(prefix) :].strip(_EDGE_PUNCT_CHARS)
            if target:
                norm = f"create a dive-in about {target}"[:MAX_QUESTION_CHARS]
                return NormalizedTranscript(
                    raw=raw,
                    normalized=norm,
                    hint=norm,
                    matched_pattern=tag,
                    language_hint="es",
                )

    bare_es = _ES_BARE_DIVE.get(lower)
    if bare_es is not None:
        return NormalizedTranscript(
            raw=raw,
            normalized="dive in",
            hint="dive in",
            matched_pattern=bare_es,
            language_hint="es",
        )

    for prefix, tag in _ES_DIVE_INTO_PREFIXES:
        if lower.startswith(prefix):
            target = core[len(prefix) :].strip(_EDGE_PUNCT_CHARS)
            if target:
                norm = f"dive into {target}"[:MAX_QUESTION_CHARS]
                return NormalizedTranscript(
                    raw=raw,
                    normalized=norm,
                    hint=norm,
                    matched_pattern=tag,
                    language_hint="es",
                )

    # 4. German create-dive-in / dive-into / bare dive-in
    for prefix, tag in _DE_CREATE_DIVE_PREFIXES:
        if lower.startswith(prefix):
            target = core[len(prefix) :].strip(_EDGE_PUNCT_CHARS)
            if target:
                norm = f"create a dive-in about {target}"[:MAX_QUESTION_CHARS]
                return NormalizedTranscript(
                    raw=raw,
                    normalized=norm,
                    hint=norm,
                    matched_pattern=tag,
                    language_hint="de",
                )

    bare_de = _DE_BARE_DIVE.get(lower)
    if bare_de is not None:
        return NormalizedTranscript(
            raw=raw,
            normalized="dive in",
            hint="dive in",
            matched_pattern=bare_de,
            language_hint="de",
        )

    for prefix, tag in _DE_DIVE_INTO_PREFIXES:
        if lower.startswith(prefix):
            target = core[len(prefix) :].strip(_EDGE_PUNCT_CHARS)
            if target:
                norm = f"dive into {target}"[:MAX_QUESTION_CHARS]
                return NormalizedTranscript(
                    raw=raw,
                    normalized=norm,
                    hint=norm,
                    matched_pattern=tag,
                    language_hint="de",
                )

    return NormalizedTranscript(raw=raw, normalized=raw)


# ── Explicit create/deeper intent & session offer helpers (linear time, O(n)) ────────────────────────────────

_INTERROGATIVE_PREFIXES: tuple[str, ...] = (
    "what ",
    "what's ",
    "whats ",
    "why ",
    "how ",
    "who ",
    "who's ",
    "whom ",
    "whose ",
    "when ",
    "where ",
    "where's ",
    "which ",
    "did ",
    "does ",
    "do ",
    "is ",
    "are ",
    "was ",
    "were ",
    "has ",
    "have ",
    "had ",
    "qué ",
    "que ",
    "por qué ",
    "por que ",
    "cómo ",
    "como ",
    "cuándo ",
    "cuando ",
    "dónde ",
    "donde ",
    "quién ",
    "quien ",
    "cuál ",
    "cual ",
    "was ",
    "warum ",
    "wieso ",
    "weshalb ",
    "wie ",
    "wann ",
    "wer ",
    "wo ",
    "woher ",
    "wohin ",
    "welche ",
    "welcher ",
    "welches ",
)

_EXPLICIT_VIDEO_VERBS: tuple[str, ...] = (
    "create",
    "creating",
    "make",
    "making",
    "build",
    "building",
    "draw",
    "drawing",
    "generate",
    "generating",
    "render",
    "rendering",
    "want",
    "give me",
    "show me",
    "get me",
    "crea",
    "crear",
    "haz",
    "hacer",
    "quiero",
    "erstelle",
    "erstellen",
    "mach",
    "mache",
    "machen",
)

_EXPLICIT_VIDEO_NOUNS: tuple[str, ...] = (
    "video",
    "vídeo",
    "dive-in",
    "dive in",
    "bonus level",
    "bonus scene",
    "explainer",
    "short clip",
    "inmersión",
    "inmersion",
)

_EXPLICIT_BARE_INTENTS: frozenset[str] = frozenset(
    {
        "dive in",
        "dive deeper",
        "dive in deeper",
        "go deeper",
        "dig deeper",
        "zoom in deeper",
        "zoom in closer",
        "explain more",
        "explain me more",
        "tell me more",
        "make a dive-in",
        "make a dive in",
        "create a dive-in",
        "create a dive in",
        "make dive-in",
        "create dive-in",
        "make a video",
        "make a short video",
        "make another video",
        "create a video",
        "create a short video",
        "create another video",
        "another video",
        "new dive-in",
        "new dive in",
        "bonus level",
        "explícame más",
        "explicame mas",
        "cuéntame más",
        "cuentame mas",
        "erklär mir mehr",
        "erklaer mir mehr",
        "erzähl mir mehr",
        "erzaehl mir mehr",
        "geh tiefer",
        "tiefer gehen",
    }
)

_EXPLICIT_LEADING_PREFIXES: tuple[str, ...] = (
    "dive into ",
    "dive in ",
    "dive deeper ",
    "go deeper ",
    "dig deeper ",
    "zoom into ",
    "zoom in deeper ",
    "let's go inside ",
    "lets go inside ",
    "go inside ",
    "take me inside ",
    "take me into ",
    "enter ",
    "explain more ",
    "explain me more ",
    "tell me more ",
    "create dive-in ",
    "create dive in ",
    "make dive-in ",
    "make dive in ",
    "another video ",
    "another short video ",
    "new video ",
    "new dive-in ",
    "new dive in ",
    "short video about ",
    "short video on ",
    "bonus level ",
    "explícame más ",
    "explicame mas ",
    "cuéntame más ",
    "cuentame mas ",
    "vamos más profundo",
    "vamos mas profundo",
    "erklär mir mehr ",
    "erklaer mir mehr ",
    "erzähl mir mehr ",
    "erzaehl mir mehr ",
    "geh tiefer ",
)

_AFFIRMATIVE_EXACT: frozenset[str] = frozenset(
    {
        "yes",
        "yeah",
        "yep",
        "yup",
        "sure",
        "sure thing",
        "do it",
        "let's do it",
        "lets do it",
        "please do",
        "please",
        "yes please",
        "yeah please",
        "yep please",
        "sure please",
        "do it please",
        "okay",
        "ok",
        "okay please",
        "ok please",
        "okay do it",
        "ok do it",
        "go ahead",
        "go for it",
        "make it",
        "build it",
        "create it",
        "draw it",
        "sounds good",
        "sounds great",
        "i'd love that",
        "id love that",
        "love that",
        "why not",
        "absolutely",
        "definitely",
        "of course",
        "sí",
        "si",
        "sí por favor",
        "si por favor",
        "claro",
        "claro que sí",
        "claro que si",
        "dale",
        "hazlo",
        "vale",
        "por supuesto",
        "ja",
        "ja bitte",
        "gerne",
        "ja gerne",
        "mach das",
        "klar",
        "auf jeden fall",
    }
)

_AFFIRMATIVE_PREFIXES: tuple[str, ...] = (
    "yes ",
    "yeah ",
    "yep ",
    "yup ",
    "sure ",
    "do it ",
    "go ahead ",
    "go for it ",
    "sí ",
    "si ",
    "claro ",
    "ja ",
    "gerne ",
)

_NEGATIVE_EXACT: frozenset[str] = frozenset(
    {
        "no",
        "nope",
        "nah",
        "no thanks",
        "no thank you",
        "not now",
        "not right now",
        "maybe later",
        "skip",
        "skip it",
        "nein",
        "nein danke",
        "no gracias",
    }
)

_NEGATIVE_TOKENS: tuple[str, ...] = (
    " no ",
    " nope ",
    " not ",
    " don't ",
    " dont ",
    " never ",
    " nein ",
)

_VIDEO_OFFER_MARKERS: tuple[str, ...] = (
    "short video",
    "another video",
    "new video",
    "a video about",
    "a video on",
    "make a video",
    "create a video",
    "dive-in",
    "dive in",
    "bonus level",
    "video corto",
    "vídeo corto",
    "kurzes video",
)


def _has_verb_and_video_noun(lower_text: str) -> bool:
    padded = f" {lower_text} "
    has_verb = any(
        f" {v} " in padded or lower_text.startswith(f"{v} ")
        for v in _EXPLICIT_VIDEO_VERBS
    )
    if not has_verb:
        return False
    return any(noun in lower_text for noun in _EXPLICIT_VIDEO_NOUNS)


def has_explicit_dive_intent(raw_text: str) -> bool:
    """Return True iff `raw_text` explicitly asks to create a video/dive-in, dive in, or go deeper.

    Questions (`what`, `why`, `how`, `who`, `when`, `where`, `did`, `is`...) return `False` unless
    they explicitly ask to create/make/draw a video, dive-in, or bonus level. Runs in O(n) time.
    """
    capped = (raw_text or "").strip()[:MAX_QUESTION_CHARS]
    if not capped:
        return False

    norm = normalize_transcript(capped)
    raw_core = _strip_fillers(capped).lower()
    norm_core = _strip_fillers(norm.normalized).lower()
    if not raw_core and not norm_core:
        return False

    # Explicit verb + video/dive-in/bonus-level request anywhere in the utterance (e.g. "create another video about X",
    # "how about making a short video on feathers?", "make a dive-in for D2").
    if _has_verb_and_video_noun(raw_core) or _has_verb_and_video_noun(norm_core):
        return True

    # Pure informational questions ("what did T. rex eat?", "how deep do whales dive?", "why do cells die in...")
    # must NEVER be treated as dive-in creation intent.
    if any(raw_core.startswith(q) for q in _INTERROGATIVE_PREFIXES):
        return False

    for candidate in (norm_core, raw_core):
        if candidate in _EXPLICIT_BARE_INTENTS:
            return True
        if any(candidate.startswith(prefix) for prefix in _EXPLICIT_LEADING_PREFIXES):
            return True

    return False


def is_affirmative_offer_reply(raw_text: str) -> bool:
    """Return True when `raw_text` is a short 'yes' / 'sure' / 'do it' acceptance of a prior offer."""
    capped = (raw_text or "").strip()[:MAX_QUESTION_CHARS]
    if not capped or "?" in capped:
        return False

    folded = _WHITESPACE_RE.sub(" ", capped.replace(",", " ")).strip(_EDGE_PUNCT_CHARS).lower()
    if not folded or len(folded) > 96:
        return False

    if folded in _AFFIRMATIVE_EXACT:
        return True

    padded = f" {folded} "
    if any(neg in padded for neg in _NEGATIVE_TOKENS):
        return False
    if any(folded.startswith(q) for q in _INTERROGATIVE_PREFIXES):
        return False

    return any(folded.startswith(prefix) for prefix in _AFFIRMATIVE_PREFIXES)


def is_negative_offer_reply(raw_text: str) -> bool:
    """Return True when `raw_text` declines a prior offer ('no', 'no thanks', 'not right now')."""
    capped = (raw_text or "").strip()[:MAX_QUESTION_CHARS]
    if not capped:
        return False
    folded = _WHITESPACE_RE.sub(" ", capped.replace(",", " ")).strip(_EDGE_PUNCT_CHARS).lower()
    return folded in _NEGATIVE_EXACT or folded.startswith(("no ", "nope ", "nein "))


def is_video_offer_text(reply_text: str) -> bool:
    """Return True when an assistant reply ends with / contains an offer to create a short video or dive-in."""
    capped = (reply_text or "").strip()[:1000]
    if not capped or ("?" not in capped and "¿" not in capped):
        return False
    lower = capped.lower()
    return any(marker in lower for marker in _VIDEO_OFFER_MARKERS)
