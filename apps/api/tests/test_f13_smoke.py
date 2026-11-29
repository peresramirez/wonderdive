"""F13 client tests. Unit tests need no network; the live smoke test runs only when ESPRESSO_API_KEY is set."""
import os
from pathlib import Path

import httpx
import pytest

from app.services.f13 import DrawResult, F13Client, F13Error, analyse, strip_background

ASSETS = Path(__file__).resolve().parents[3] / "labs" / "examples" / "assets"
HEART = (ASSETS / "heart.svg").read_text(encoding="utf-8")
DRAGON = (ASSETS / "dragon.svg").read_text(encoding="utf-8")
FAKE_KEY = "unit-test-placeholder-not-a-real-key"


# ── Parser (no network) ─────────────────────────────────────────────────────────────────────────────────────
def test_heart_is_a_diagram_with_labels():
    kind, parts, labels = analyse(HEART)
    assert kind == "diagram"
    assert parts == []
    assert "Left atrium" in labels and "Aorta" in labels
    assert len(labels) >= 10
    assert "Oxygenated blood" not in labels  # legend, not a label


def test_dragon_is_a_drawing_with_named_parts():
    kind, parts, labels = analyse(DRAGON)
    assert kind == "drawing"
    assert len(parts) > 50
    names = {p.name for p in parts}
    assert {"wing", "tail", "head"} <= names
    assert all(isinstance(p.id, int) for p in parts)
    assert "wing" in labels  # labelled drawing: its <text> lines


def test_strip_background():
    assert 'data-role="background"' in HEART
    assert 'data-role="background"' not in strip_background(HEART)


# ── Validation and errors (fake transport, no network) ──────────────────────────────────────────────────────
def make_client(handler) -> F13Client:
    return F13Client(api_key=FAKE_KEY, base_url="https://f13.test/v1", transport=httpx.MockTransport(handler))


@pytest.mark.parametrize("kwargs, message", [
    ({"request": "   "}, "non-empty"),
    ({"request": "x" * 8001}, "longer than"),
    ({"request": "a fox", "language": "xx"}, "55 codes"),
    ({"request": "a fox", "labels": "yes"}, "True or False"),
])
async def test_validation(kwargs, message):
    async with make_client(lambda r: httpx.Response(500)) as f13:
        with pytest.raises(F13Error) as e:
            await f13.draw(**kwargs)
    assert message in e.value.message and e.value.code == "invalid_request"


async def test_request_body_and_success():
    seen = {}

    def handler(req: httpx.Request):
        seen["auth"] = req.headers["authorization"]
        seen["body"] = req.read().decode()
        return httpx.Response(200, json={"choices": [{"message": {"content": HEART}}]})

    async with make_client(handler) as f13:
        pic = await f13.draw("a red fox", labels=True, language="de")
    assert '"labels":true' in seen["body"].replace(" ", "")
    assert '"language":"de"' in seen["body"].replace(" ", "")
    assert seen["auth"] == f"Bearer {FAKE_KEY}"
    assert isinstance(pic, DrawResult) and pic.kind == "diagram"
    assert FAKE_KEY not in repr(pic) and FAKE_KEY not in repr(f13)


@pytest.mark.parametrize("status, code", [(401, "invalid_api_key"), (422, "unsupported_request"), (429, "rate_limit_exceeded"), (502, "generation_failed")])
async def test_errors_are_mapped(status, code):
    def handler(req):
        return httpx.Response(status, headers={"Retry-After": "2"}, json={"error": {"message": f"bad {FAKE_KEY}"}})

    async with make_client(handler) as f13:
        with pytest.raises(F13Error) as e:
            await f13.draw("a red fox")
    assert e.value.code == code and e.value.status == status
    assert FAKE_KEY not in str(e.value) and FAKE_KEY not in repr(e.value)
    if status == 429:
        assert e.value.retry_after == 2.0


async def test_not_svg():
    async with make_client(lambda r: httpx.Response(200, json={"choices": [{"message": {"content": "hello"}}]})) as f13:
        with pytest.raises(F13Error) as e:
            await f13.draw("a red fox")
    assert e.value.code == "not_svg"


# ── Live smoke test (cached diagram, fast) ──────────────────────────────────────────────────────────────────
@pytest.mark.skipif(not os.environ.get("ESPRESSO_API_KEY"), reason="ESPRESSO_API_KEY not set")
async def test_live_heart():
    key = os.environ["ESPRESSO_API_KEY"]
    async with F13Client() as f13:
        pic = await f13.draw("the human heart, labelled")
    assert pic.svg.lstrip().startswith("<svg")
    assert pic.kind == "diagram"
    assert len(pic.labels) >= 10
    assert key not in repr(pic) and key not in repr(f13)
