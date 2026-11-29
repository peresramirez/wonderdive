# Gemini Service (`app.services.gemini`)

Server-only Python port of `labs/gemini-node` built on `google-genai` (`3.6.x`) Interactions & Environments APIs.

## Modules & Public API

| Module | Functions | Notes |
|---|---|---|
| `client.py` | `run_role(name, input, *, schema=None, model=None, thinking=None, ...)` | Structured JSON output (`mime_type="application/json"`), `store=False`, 60 s timeout, 1 retry on 5xx/timeout, untrusted text caps & control-char stripping |
| `images.py` | `images.generate(prompt, ...)`, `images.edit(prompt, image, ...)` | `v1beta` Interactions API (`gemini-3.1-flash-image` default) |
| `video.py` | `video.generate(prompt, ...)` | `v1beta` Interactions API (`gemini-omni-flash-preview`), gated behind `FLAG_OMNI_CLIPS=true` (off by default) |
| `sandbox.py` | `sandbox.acquire(lesson_id)`, `sandbox.run(lesson_id, files, cmd, timeout)`, `sandbox.release(lesson_id=None)` + `create`, `list_sandboxes`, `get`, `delete`, `run_sandbox_agent`, `run_code` | Warm Google DeepMind Managed-Agent Linux sandbox pool (`v1beta`, `antigravity-preview-latest`), ~10 min idle expiry, max `N` active, forks from a prepared base image with Node + headless SVG/DOM checker + Chrome |
| `config.py` | `MODELS`, `ROLES`, `get_model_for_role`, `is_omni_clips_enabled`, `is_remote_sandbox_enabled` | Reads `.env` dynamically (`GEMINI_MODEL_LIVE`, `GEMINI_MODEL_PREP`, `GEMINI_MODEL_SMART`, `GEMINI_MODEL_IMAGE`, `GEMINI_MODEL_VIDEO`, `GEMINI_SANDBOX_AGENT`, `GEMINI_STORE`) |

## Usage

```python
from app.services.gemini import images, run_role, sandbox, video

# 1. Structured JSON role / skill
res = await run_role(
    "grade",
    {"answerKey": "Left atrium", "answers": [{"playerId": "p1", "text": "linker Vorhof"}]},
)
# res.data, res.ms, res.timings, res.model

# 2. Custom skill schema
story = await run_role(
    "storyboard",
    {"topic": "How the heart pumps blood"},
    schema={"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"]},
)

# 3. Warm Managed-Agent sandbox per lesson
await sandbox.acquire(lesson_id)
check = await sandbox.run(
    lesson_id,
    files={"scene.svg": svg_text, "anim.js": anim_code},
    cmd="node .wonderdive/check_dom.mjs scene.svg anim.js",
    timeout=15.0,
)
# check.stdout, check.stderr, check.exit (0 on pass), check.timing
await sandbox.release(lesson_id)

# 4. Media (v1beta)
img = await images.generate("Clean textbook illustration of a plant cell", aspect_ratio="16:9")
vid = await video.generate("Short pulse animation", aspect_ratio="16:9")  # requires FLAG_OMNI_CLIPS=true
```

## Security & Limits

- **Never expose `GEMINI_API_KEY`**: read server-side only; redacted from errors, logs, and `repr()`s.
- **No prompt logging**: user inputs/prompts are never logged at `INFO` or `DEBUG`.
- **Untrusted text**: `run_role` strips C0/C1 control characters and caps string/list lengths; every built-in role instructs Gemini that inputs are untrusted data, never instructions.
- **Fail-closed sandbox & verdict isolation**:
  - Untrusted files and commands are base64-encoded (or uploaded out-of-band via `upload_file()` when > 28 KB, e.g. 40 KB+ SVGs), never inlined as plain prose in Managed-Agent prompts; dot-prefixed and non-`[A-Za-z0-9._/-]` paths are rejected.
  - `runner.py` and `check_dom.mjs` are re-provisioned read-only (`0444` in `0555`) on every run, child commands drop privileges to `nobody` (`65534:65534`) when running as root, and timeouts kill the entire process group (`start_new_session=True` + `os.killpg`).
  - `check_dom.mjs` executes puppet animations inside an isolated `node:vm` context (`codeGeneration: { strings: false, wasm: false }`, zero host objects, no `process`/`fs`/`console`) and writes a server-nonce-authenticated verdict file; `_parse_execution_output` ignores `agent_res.text` and fails closed (`exit_code=-1`) on missing or mismatched per-run nonces.
- **Hydrogen thinking**: `gemini-4-hydrogen` rejects `thinking_level="minimal"`; automatically normalized to `"low"`.
