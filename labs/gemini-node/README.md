# Gemini Clients in Diagram Showdown

All Gemini calls stay strictly on the server (`labs/gemini-node/*.mjs` throws immediately if imported in browser code). Every client uses `@google/genai` `3.6.1` and the Interactions API, with `store: false` by default (`GEMINI_STORE=true` to opt in) so student answers are never persisted in Google's interaction storage.

## Clients Overview

| File | Exports | Purpose |
|---|---|---|
| `labs/gemini-node/client.mjs` | `gemini`, `runRole`, `isGeminiConfigured` (+ re-exports all below) | Core client & schema-enforced JSON roles (`plan`, `translate`, `grade`, `followup`, `verify`, `dive`, `f13request`) |
| `labs/gemini-node/images.mjs` | `generateImage`, `editImage`, `IMAGE_MODELS` | Native image generation & editing (`v1beta` Interactions API) |
| `labs/gemini-node/video.mjs` | `generateVideo`, `VIDEO_MODELS` | MP4 video generation via `gemini-omni-flash-preview` (`v1beta` Interactions API) |
| `labs/gemini-node/sandbox.mjs` | `runSandboxAgent`, `runCodeExecution`, `createSandbox`, `listSandboxes`, `getSandbox`, `deleteSandbox`, `SANDBOX_AGENTS` | Hosted Linux remote sandboxes (`antigravity-preview-latest`) + fast inline Python `code_execution` |
| `labs/gemini-node/config.mjs` | `MODELS`, `ROLES`, `STORE` | Central model defaults, `.env` overrides, prompts, and JSON schemas |

## Setup & Smoke Checks

1. Create an API key at https://aistudio.google.com/apikey and put `GEMINI_API_KEY=...` in `.env` (git-ignored).
2. Run checks:
   ```bash
   npm run gemini:check                        # default: plan, translate, grade, followup
   npm run gemini:check -- grade translate     # run selected roles only
   npm run gemini:check -- code sandbox        # test inline Python + hosted Linux sandbox
   npm run gemini:check -- image video         # test image (JPEG/PNG) + video (MP4) generation
   ```

## Models & `.env` Overrides

| Tier / Service | Default | Allowed Alternatives on Key | `.env` Override |
|---|---|---|---|
| `live` | `gemini-4-hydrogen` | `gemini-4-argon`, `gemini-4-carbon` | `GEMINI_MODEL_LIVE` |
| `prep` | `gemini-4-carbon` | `gemini-4-argon`, `gemini-4-hydrogen` | `GEMINI_MODEL_PREP` |
| `smart` | `gemini-4-carbon` | `gemini-4-neon`, `gemini-4-argon` | `GEMINI_MODEL_SMART` |
| `image` | `gemini-3.1-flash-image` | `gemini-nano-banana-2.1`, `gemini-3.1-flash-lite-image`, `gemini-3-pro-image`, `gemini-2.5-flash-image` | `GEMINI_MODEL_IMAGE` |
| `video` | `gemini-omni-flash-preview` | – *(standalone `veo-*` requires Vertex/Enterprise)* | `GEMINI_MODEL_VIDEO` |
| `sandboxAgent` | `antigravity-preview-latest` | `antigravity-preview-09-2026`, `antigravity-preview-05-2026` | `GEMINI_SANDBOX_AGENT` |

Measured latencies on 2026-11-28:
- **Structured roles**: `grade` ~2.1 s (`hydrogen`), `plan` ~5.1 s (`carbon`), `translate` ~6.5 s (`carbon`), `followup` ~13.3 s (`carbon`).
- **Sandboxes**: `runCodeExecution` ~4.1 s (`hydrogen`); `runSandboxAgent` (`antigravity-preview-latest` + `environment: "remote"`) ~9.1 s.
- **Media**: `generateImage` ~8.6 s (`gemini-3.1-flash-image`); `generateVideo` ~29.8 s (`gemini-omni-flash-preview`, `video/mp4`).

## Usage Examples (Server Code Only)

```js
import {
  runRole,
  generateImage,
   editImage,
  generateVideo,
  runCodeExecution,
  runSandboxAgent,
  deleteSandbox,
} from "./labs/gemini-node/client.mjs";

// 1. Structured JSON role
const { data } = await runRole("grade", {
  answerKey: "Left atrium",
  answers: [{ playerId: "p1", text: "linker Vorhof" }],
});

// 2. Image generation & editing
const img = await generateImage("Clean textbook illustration of a plant cell", { aspectRatio: "16:9" });
// img.buffer (Buffer), img.dataB64, img.mimeType

// 3. Video generation (MP4)
const vid = await generateVideo("Short animation of blood flowing from left atrium to left ventricle");
// vid.buffer (MP4 Buffer), vid.dataB64, vid.mimeType === "video/mp4"

// 4. Inline Python code execution sandbox
const py = await runCodeExecution("Calculate the mean and standard deviation of [82, 91, 76, 95]");

// 5. Hosted Linux sandbox (Antigravity Managed Agent)
const turn1 = await runSandboxAgent("Create a script quiz_stats.py and run it", { environment: "remote" });
// Reuse the same Linux container in a follow-up turn, then clean it up:
const turn2 = await runSandboxAgent("Add CSV export and test it", {
  environment: turn1.environmentId,
  previousInteractionId: turn1.id,
  cleanup: true, // deletes the remote sandbox after completion
});
```

## Side-Challenge Checklist (Best use of Gemini)
- [x] Gemini 4 models (`gemini-4-hydrogen`, `gemini-4-carbon`) in the live core path
- [x] Multimodal / Managed Agent / Sandbox clients wired (`images.mjs`, `video.mjs`, `sandbox.mjs`)
- [ ] Core product and agent logic written during the hackathon (28–29 Nov)
- [ ] Public repo with clean commit history
- [x] README documents the models used
- [x] Zero exposed API keys: `.env` is git-ignored; run `npm run security:scan` before making the repo public
