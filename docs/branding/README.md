# Wonderdive · Field Guide

**Any topic. A lesson you can play.** Field Guide is Wonderdive’s visual identity, not a new product name or a science curriculum. A learner might bring a guitar question, a history worksheet, a drawing of a pulley, or a voice note about fractions. The notebook belongs to the learner; their question determines what goes in it.

![Field Guide cover illustration: an explorer sketches a stone bridge, guitar and ringed planet.](assets/field-guide.webp)

**Open the [visual reference](index.html) in a browser.** From a clone, open it directly; no install, account, network, or keys are needed. See [screen patterns and integration checklist](screens.md) before applying the brand to the product.

## What to say

| Role | Copy |
|---|---|
| Brand line | Learning doesn’t have to be boring. |
| First question | What do you wonder about? |
| Promise | Bring a topic, photo, PDF or voice note. Wonderdive turns it into a narrated video lesson where the pictures draw themselves. Pause on a part, ask why, then dive in. |
| Main action | Start lesson |
| Secondary action | Watch demo — the **explainer video**, not a sample lesson |
| Example action | Try the heart lesson — explicitly label it a cached example |

Write like a patient field partner: **curious, specific, kind**. Use short verbs (*watch, pause, ask, dive*) and concrete questions. Say “Tap the string to see why the note changes,” not “unlock your personalized learning journey.” Give an explanation and a retry, not a red cross and a loss. Don’t promise that a live feature works just because there is a control for it.

## Visual kit

- **Signature:** Set *Wonderdive* in Georgia at a medium/bold weight beside the [leaf mark](assets/leaf.svg) (light/dark lockups for GitHub and docs live at [`assets/wordmark-light.svg`](assets/wordmark-light.svg) and [`assets/wordmark-dark.svg`](assets/wordmark-dark.svg)). The mark is a notebook emblem, not a biology icon. Leave at least half the mark’s height clear around the lockup. At small sizes, use the mark at 24 px; keep the accessible product name. When the wordmark is adjacent, the image is decorative (`alt=""`).
- **Illustration:** Use the [approved cover](assets/field-guide.webp) in its original 4:3-ish frame: warm paper, graphite contours, washes of ochre, fern green and russet. Combine subjects; never make a single heart, leaf or planet stand for the entire product. Do not bake UI text into illustrations. The cover is editorial art; use the actual lesson’s F13 drawings for teaching.
- **Typography:** Georgia for the signature and questions (40–76 px responsive hero, 28–44 px section titles); Plus Jakarta Sans for body and controls (16–20 px, line height 1.5–1.65). System sans is the offline fallback. Use sentence case. Reserve 12–13 px monospace for short labels like “Field note 02”; never set a lesson paragraph in it.
- **Surfaces:** One paper background; an off-white sheet for the composer, a figure or the stage. Use thin rules and modest corners. A single strip of tape is enough. Keep the diagram itself free of texture, decorative filters and overlays that intercept part selection.

### Color roles

[Scoped CSS tokens](tokens.css) are the implementation source. Pair colors by role rather than inventing a new palette per screen.

| Role | Hex | Use |
|---|---|---|
| Paper / sheet | `#F7F1DF` / `#FFFDF4` | Page / writing and drawing surfaces |
| Ink / secondary ink | `#23362D` / `#576457` | Body / readable hints and captions |
| Forest | `#245642` | Primary CTA, links, focus and mark |
| Ochre | `#E8BB60` | Tape and active checkpoint fill; use forest text, not white |
| Russet | `#A43E2F` | One editorial emphasis or error with explanatory text |
| Rule | `#BDB9A5` | Decorative dividers; not the only boundary of a control |

Forest on paper is **7.5:1**; secondary ink on paper is **5.5:1**; sheet on forest is **8.3:1**; forest on ochre is **4.7:1** (WCAG relative luminance). Keep these pairings for normal text. A dashed outline alone is not feedback: add a label such as “Paused” or “Try again.”

## Interaction and accessibility

1. Keep the prompt visible and editable above the fold. Examples fill the input; they are **not** the only topics supported.
2. Use a 44 px minimum target. Keep an offset, high-contrast focus ring. Put input labels in HTML; placeholders are examples, not labels.
3. Animate only a drawing stroke or a short sheet reveal. Never blur, hide or move the headline to make an entrance. Respect reduced motion; narration and play/pause remain available without animation.
4. Design for students first and younger readers without infantilizing adults. Keep the existing audience settings and Teen default. Text-only use must work; no microphone on page load or on hover in Kid mode. Follow [product and consent scope](../product.md#audience-decision).
5. Distinguish the promise from the available build. A health check or configured provider is not evidence that custom lessons can be created. Show the cached example as an example, never pass it off as a lesson generated for the learner’s question.
