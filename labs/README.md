# labs/: working prototypes, kept as reference

Not part of the product build. Each lab works on its own and is the source the product code ports from.

| Lab | Run | Ported into |
|---|---|---|
| `zoom-theatre/` | `python3 -m http.server 8791` in the repo root → http://127.0.0.1:8791/labs/zoom-theatre/ | `apps/web/components/player` |
| `f13-playground/` | `npm run playground` → http://127.0.0.1:8792 | `apps/web/public/sandbox.html`, `apps/api` animate route |
| `examples/` | open `labs/examples/index.html` | player modes, animated logo |
| `gemini-node/` | `npm run gemini:check` | `apps/api/app/services/gemini` (Python) |
