# Wonderdive pitch

[Present at `/pitch`](https://wonderdive.vercel.app/pitch) · [2-Min Demo Video](https://vimeo.com/1250995306) · [Stage script](script.md) · [Jury Q&A](qa.md)

Open `index.html` directly to rehearse offline. Use the arrow keys to navigate, **N** for speaker notes, **End** for the live-app QR, or print to PDF. The deck opens with the Einstein-attributed fish quote (`#1`), the three-line pain → realization → vision build (`#2`), and two *why* slides (*People learn differently* and *Built for neurodivergent learners too* with verified peer-reviewed citations) before introducing Wonderdive (`#5`); a link ending in `/pitch#14` opens the architecture diagram. On the demo slide (`#12`), a two-column layout pairs five key-feature highlights with the 16:9 45-second walkthrough (`/pitch/wonderdive-demo-45s.mp4`, or a local video override in speaker notes).

## Edit and publish

- `index.html`, `deck.css`, `deck.js`: slide content, appearance, and interactions.
- `assets/`: only the illustrations, filmstrip states, QR, and technology marks used by the deck.
- `script.md`: source for slide notes. Keep one numbered heading per slide.

From the repository root, run:

```sh
node docs/pitch/build.mjs         # refresh notes.js and the self-contained web copy
node docs/pitch/build.mjs --check # fail if either generated file is stale
```

Commit the generated outputs with your changes. The web app rewrites `/pitch` to `apps/web/public/pitch-deck.html`. All images, styles, scripts, and notes are embedded in that single file, so Vercel can deploy from `apps/web` without reaching outside its project root. No backend or provider keys are required.

## Artwork and marks

The Field Guide illustrations, pencil, and wordmark come from Wonderdive’s [landing prototype](../../labs/field-guide-landing/). The spinal-disc filmstrip reuses the F13 drawing at different crops. The QR opens the live application, not the repository.

The GitHub mark is from [Primer Octicons](https://github.com/primer/octicons/blob/main/LICENSE); the Gradium monogram is from [Gradium](https://gradium.ai/logos/monogram.svg). Vercel, FastAPI, Supabase, and Gemini marks use [Simple Icons](https://simpleicons.org/); marks identify their respective products.
