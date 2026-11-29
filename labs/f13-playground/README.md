# F13 playground

A local page to test what F13's Espresso model can draw and how long it takes. Type a wish ("animate a logo of a
pear"), optionally let Gemini rewrite it into an F13 request, and watch the picture draw itself in. Every run is
timed (F13, Gemini, server, round trip) and kept in a timing table with min / median / max per kind.

```bash
npm run playground          # from big-hack-berlin/, needs ESPRESSO_API_KEY (+ GEMINI_API_KEY for rewriting) in .env
open http://127.0.0.1:8792
```

## What it does
- `server.mjs` (Node, no dependencies, 127.0.0.1 only, port 8792 or `PLAYGROUND_PORT`)
  - `POST /api/draw` `{ request, labels?, language?, photo?, rewrite? }` → `{ svg, photo, request, kind, parts, labels, bytes, timings, animation }`
  - `rewrite: true` runs the Gemini role `f13request` (gemini-4-hydrogen) to turn a wish into one English F13 request and
    an animation style (draw / bounce / spin / pulse / none).
  - `GET /api/history`: the last 50 runs (request, timings, kind, size, status; no SVGs, no keys).
- `index.html`: prompt, example chips, live stopwatch, the sanitised SVG drawn in part by part, the animation style,
  replay, download SVG, photo wipe, metrics and the timing tables.

## Safety
Keys never leave the server; only method, path, status and time are logged. Strict body validation (known fields,
types, 500-char request, F13's 55 language codes, 4 KB body), JSON content type only, host and origin checks (no
DNS-rebinding or cross-site calls), a CSP on the page, and F13 SVGs sanitised before they reach the DOM. F13's
2 requests/second limit is respected with a small queue.

## Measured on 2026-11-28 (curl)
| Wish / request | Gemini | F13 | Server total |
|---|---|---|---|
| "animate a logo of a pear" → `a pear, flat logo style` (pulse) | 1.57 s | 7.20 s | 8.77 s |
| `the human heart, labelled` | – | 0.27 s (cached) | 0.27 s |
| `hello how are you` (F13 drew a person, 15 parts) | – | 11.15 s | 11.40 s |
| `hello, how are you today?` | – | 1.84 s | 1.84 s |
| `?` → F13 `502 generation_failed` | – | 0.81 s | 0.81 s |

F13 now draws almost anything (even small talk); the documented `422 unsupported_request` did not appear in these tests.

## Make it move (Gemini writes animation code, a sandbox runs it)

After a drawing appears, the **Make it move** card asks what should happen ("ride to the right with the wheels
rolling", "fall apart into pieces and snap back together", or anything else). No templates:

1. The page measures the drawing's named parts (F13 `component-N` groups and their `<!--name-->`) and sends the names
   and boxes, never the key, to `POST /api/animate`.
2. `animate.mjs` asks Gemini (Hydrogen by default; Carbon/Argon selectable) to write the body of
   `function (svg, parts, api)` against a small API (`api.set`, `api.loop`, `api.clusters`, `api.pivot`, `api.byName`,
   `api.root`, `api.wrap`, `api.wave`). The code is screened (no network, DOM, eval, timers or endless loops) and
   retried once if it breaks the rules.
3. The page runs it in `sandbox.html` inside `<iframe sandbox="allow-scripts">` (no `allow-same-origin`, so an opaque
   origin) served with `default-src 'none'` and `sandbox allow-scripts`: it cannot reach the network, this page, its
   storage or any key. It talks only through `postMessage`.
4. If the code throws, or nothing moves within 8 s, the error goes back to Gemini, which fixes the code (up to 2 fixes).

Measured: "ride to the right with the wheels rolling" → 21 lines in 5.0 s (6.6 s to moving, wheels roll by
distance ÷ radius); "fall apart into pieces and snap back together" → 41 lines in 5.7 s (7.2 s to moving).

Why not Google's sandboxes for this: Gemini's code-execution tool and the managed-agent Linux sandboxes run on
Google's servers and cannot move parts in the viewer's browser (and take seconds to start). They fit an "Export MP4"
step later (a managed agent renders the animation to video).
