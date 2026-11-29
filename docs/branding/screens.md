# From a question to a field note

Use this handoff with the [brand kit](README.md), the [visual reference](index.html) and the [API contract](../api.md). These are design and integration requirements, not a claim that every feature is live.

## Landing: the learner writes first

| Order | Learner sees | Behavior |
|---|---|---|
| 1 · Invitation | Leaf + Wonderdive, “What do you wonder about?”, a brief promise and the cross-subject illustration. | Chat comes before the illustrated tour, including at phone width. |
| 2 · Open question | A labeled, multi-line **chat input** and **Start lesson**. Try “Why does a shorter string sound higher?”, “How did news travel on the Silk Roads?” or “Can I picture three quarters?” | Any text is valid as a topic. Examples populate but never submit or lock the field. Keep audience/style selection. Give a clear error without clearing the draft. |
| 3 · Show, don’t substitute | **Watch demo** beside the primary action. Caption: “A video tour of Wonderdive.” | Reserved for the explainer video. While no URL is configured, use a disabled button and visible “Video coming soon.” No empty link, autoplay, placeholder host, or redirect to `/lesson/heart`. Later, use a trusted HTTPS video URL with captions and a transcript. Don’t request a microphone or load a third-party player until the learner chooses to watch. |
| 4 · How a lesson works | **Bring a question:** type one or add your material. **Watch it draw:** the narrator matches the drawing. **Pause and ask:** point to the part that puzzles you. **Try it:** answer a checkpoint; share a lesson for a friendly challenge. | Illustrate a single question across these steps (e.g. guitar string → vibrating length → higher pitch → checkpoint). Use different subjects in the example chips. |
| 5 · Try it | A separately labeled **Try the cached heart lesson** link. | This launches the playable fixture, not the explainer video. No implication that heart anatomy is the app’s scope. |

### Preserve the existing creation path

Build on the [existing composer](../../apps/web/components/create/CreatePanel.tsx), [typed client](../../apps/web/lib/api.ts) and [flags](../../apps/web/lib/flags.ts); don’t put a second form or a new API client in the marketing sections.

- In fixture mode (no `NEXT_PUBLIC_API_BASE_URL`), `createLesson` resolves to `heart`. Label this behavior **before** submission: “Demo mode: Start lesson opens the cached heart example.” Never silently substitute it on a live error.
- For live creation, trim the prompt, keep the selected audience and supported style, and send `prompt`, `upload_ids`, `audience` and `style` through `createLesson`. Disable duplicate submissions while pending; navigate to `/lesson/{lesson_id}` **from the response**, not from the prompt. Handle failed requests inline with retry.
- When the upload flow is available, follow the MIME/size limits and signed direct-upload flow in [the contract](../api.md#http-endpoints); send IDs, not file bodies, in the create request. Never offer an active-looking file or voice control if the corresponding capability is unavailable.
- Before enabling live mode, verify create **and** fetch for a fresh, non-heart topic. `GET /v1/health` alone is not this test. Keep provider credentials and service-role keys off the client.

## Video dashboard: keep the diagram in charge

This is the existing [lesson theatre](../../apps/web/app/lesson/%5Bid%5D/LessonTheatre.tsx), not a new course catalog. Keep [player](../../apps/web/components/player/Player.tsx) behavior and the real segment queue; use paper, ink and forest for the surrounding controls. Never recolor an F13 drawing’s semantic parts.

| State | Visible feedback | Action |
|---|---|---|
| Queued / building | Title from the learner’s topic; “Sketching your first scene…”; show only known progress. | Start when a playable segment exists. No fake percentage or fixed ETA. |
| Playing / paused | Large untouched drawing, captions when available, current field note, timeline. | Play/pause, inspect a named part, dive to the next level. No hover-only action. |
| Asking | Chosen part stays visible; “What would you like to know about this part?” | Text first. Where supported, offer explicit voice activation and a visible stop control. |
| Checkpoint / retry | Question, answer feedback and points if enabled. | Revisit the relevant segment on a miss. Give the answer in text, not color alone. |
| Completed / shared | Summarize progress, offer replay; show leaderboard only when supported. | Preserve the existing share/join flow. A collapsed panel must not cover the stage on a phone. |
| Failed / unavailable | Name the failed action (“This scene couldn’t load”). | Offer retry, keep available content, and distinguish a cached lesson from the user’s own. |

**Phone order:** title and status → diagram → playback and dive controls → transcript and questions → checkpoint → optional leaderboard. Keyboard users must be able to reach the same actions without triggering microphone or playback unexpectedly.

## Before shipping an app redesign

- Verify at phone and desktop widths, 200% zoom, keyboard only, and reduced motion.
- Type an original topic; switch an example back to custom text; submit once. Check retry preserves the draft, fixture routing is explicit, and live routing uses the returned ID.
- Verify the explainer and interactive lesson remain distinct, both with and without a configured video link.
- Play, pause, inspect and dive with a real lesson; test checkpoints and shared matches in supported modes. Run web tests, build and repo security scan on the latest base before review.
