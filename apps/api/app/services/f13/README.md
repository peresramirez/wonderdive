# F13 client (Espresso API)

F13's **Espresso** model turns words into **one vector picture (SVG)**: a drawing of a real thing, a textbook diagram, a
chart or a map. This folder is our Python client for it. Server-only: the key never reaches a browser.

## Quick start

```python
from app.services.f13 import F13Client, F13Error

async with F13Client() as f13:                      # reads ESPRESSO_API_KEY from the environment
    pic = await f13.draw("the human heart, labelled")
    print(pic.kind, pic.labels[:3], pic.ms)         # diagram ['Superior vena cava', 'Pulmonary valve', ...] 1200
```

Environment (in `big-hack-berlin/.env`, never in code):

| Variable | Needed | Default |
|---|---|---|
| `ESPRESSO_API_KEY` | yes | – |
| `ESPRESSO_BASE_URL` | no | `https://ls-espresso-openai-yezmxbhcwq-ew.a.run.app/v1` |
| `ESPRESSO_MODEL` | no | `espresso` (the only model) |

## `draw(request, *, labels=False, language="en", photo=False)`

### `request` — what to draw (text, 1–8000 characters)
The words choose the kind of picture. There is no "type" field.

| You want | Say it like this | Rule |
|---|---|---|
| **Drawing** of a real thing | `a red bicycle`, `the Brandenburg Gate`, `a golden retriever puppy, sitting` | Name **one** thing; add colour, pose or view if you care. This is the default when nothing else fits. |
| **Diagram** (textbook, with its labels) | `the human heart, labelled`, `cross-section of a volcano`, `Bohr model of sodium` | Name the subject the way a textbook does. **Write it in English**: a German request ("das menschliche Auge, beschriftet") came back as an unlabelled drawing. |
| **Chart** from your data | `bar chart of votes: Yes 412, No 288, Abstain 37` | Name the chart type and **put the numbers in the request**. Bar, stacked bar, line, scatter, pie, donut, radar, Gantt, timeline, flowchart, sequence diagram, decision tree, mind map, org chart, Venn, cycle, 2×2 matrix. Figures you leave out are looked up: check them. |
| **Map** | `map of Germany with Berlin, Hamburg and Munich marked` | Name the place, then what to **mark** (cities, landmarks) or **highlight** (countries); rivers can be drawn. |

Tips: steps and ideas can be left out ("flowchart of how a pull request gets merged") and F13 fills them in. One
picture per request, and **nothing is remembered** between requests: to change a picture, send the whole request again.

### `labels` — name the parts (True / False, default False)
**Drawings only.** `True` writes the name of each part beside it (with a leader line).
Diagrams, charts and maps always carry their own labels, so this changes nothing for them.

### `language` — the language of those labels (default `"en"`)
**Drawings only**, and it also renames the parts (`<!--Körper-->` instead of `<!--body-->`). A diagram's labels stay in
English (translate them yourself: they are plain text). A chart is in the language its request is written in.

| Codes (55) |
|---|
| `en fr de es it pt-PT pt-BR nl ca eu gl cy ga mt sv da nb fi is pl cs sk hu sl hr ro et lv lt bg sr sr-Latn bs mk sq el tr uk ru be zh-Hans zh-Hant ja ko id ms fil vi th hi bn ar fa ur he` |

### `photo` — also a photo of the thing (True / False, default False)
**Drawings and diagrams.** F13 also returns a PNG photo **in exactly the same frame**, so one lies over the other
(fade or wipe between them). A diagram's photo shows the object, without its words. Best effort: it can be missing,
so check `pic.photo_png` before using it.

## What comes back: `DrawResult`

| Field | What |
|---|---|
| `svg` | One complete SVG document (`width`, `height`, `viewBox`; no scripts, no external files). |
| `kind` | `diagram` (has `data-role="label"`), `map` (has `gp-clip`), `drawing` (has parts), else `chart`. |
| `parts` | Drawings: each separately drawn piece, `Part(id, name)`, from `<g id="component-N">` and its `<!--name-->`. Several can share a name (a bicycle: `tire ×3`, `rim ×4`). These make animation possible. |
| `labels` | Diagrams: one entry per labelled part (two-line labels joined). Labelled drawings: their label texts. |
| `photo_png` | The PNG bytes when `photo=True` worked, else `None`. |
| `bytes`, `ms`, `request` | SVG size, time F13 took, the request as sent. |

Inside the SVG: diagram labels are `<g data-label="left-atrium"><text data-role="label">…` with a leader line and an
anchor dot on the part; legends are `data-role="legend"`; the white backdrop is `<rect data-role="background">`
(remove it with `strip_background(svg)` to put the picture on your own colour).

## Limits
- **2 requests per second** per account (keys made for the same email count together). The client spaces requests
  550 ms apart automatically; a 429 still tells you `retry_after`.
- **Up to 300 s** per request; no automatic retries (the client never retries for you).
- **No streaming**, no image input (text in, picture out), one picture per request, nothing remembered.
- The key works **48 hours** (current one until Mon 30 Nov 12:57 CET); get a new one on the F13 page with the same email.

## How long it takes (measured 28 Nov 2026)

| Picture | Time |
|---|---|
| Textbook diagram | 0.3–1.5 s |
| Diagram + photo | 2–7 s |
| Chart or map | 3.5–6.5 s |
| Drawing | 0.6–10 s |
| Drawing with labels | 3–22 s (`a red fox`, German labels: 3.1 s; `a friendly dragon`: 21.5 s) |
| The same request again | 0.2–0.7 s (cached by F13) |

Prefetch drawings while something else is on screen; warm up demo requests once before going live.

## Errors: `F13Error(code, message, status, ms, retry_after)`

| `code` | When | What to do |
|---|---|---|
| `invalid_request` | Empty or too-long request, bad language code, non-boolean flag (checked before calling F13), or F13 refused a field | Fix the call. |
| `missing_api_key` / `invalid_api_key` | No key / wrong or expired key (48 h) | Put a fresh key in `.env`. |
| `unsupported_request` (422) | The words name nothing to draw. Rare: F13 drew a person for "hello how are you". | Ask for other words; check what came back. |
| `rate_limit_exceeded` (429) | More than 2 requests in a second | Wait `retry_after` seconds. |
| `generation_failed` (502) | F13 could not make the picture | Send it again. |
| `timeout` (504) / `network_error` | Took too long / F13 unreachable | Send it again later. |
| `not_svg` | The answer was not an SVG | Send it again; report it. |

## Security
- The key lives only on the server (`.env`, FastAPI Cloud secret). It never appears in errors or `repr()`.
- Treat the SVG as untrusted: sanitise it before inserting into a page (remove `<script>`, `on*` attributes,
  `javascript:` links, `<foreignObject>`), as the players in `labs/zoom-theatre/` and `labs/f13-playground/` do.

## Tests
`cd apps/api && .venv/bin/pytest -q` (unit tests need no network; the live test runs when `ESPRESSO_API_KEY` is set).
