# Zoom prototype: "Journey into a heartbeat"

Open it through a local server (audio): `python3 -m http.server 8791` in `big-hack-berlin/`, then
http://127.0.0.1:8791/labs/zoom-theatre/. A narrated "theatre" dive through six F13 diagrams, 1.7 m → 1.5 nm:

- **Streams in like drawing**: each level traces its outlines, fills its colours, then pops its labels in (soft ticks).
- **The camera never stops**: a slow push-in while the narrator talks, then an accelerating dive into the part; the next
  level grows out of that spot exactly as fast as the camera zooms, already drawing itself. Size meter counts down live.
- **Hover = pause**: mouse on the picture freezes everything (drawing, camera, voice, sound). Pointing at a part
  highlights it ("Click for info"); nothing plays by itself.
- **Click a part = info card**: 🔊 **Listen** plays the assistant's explanation (Gradium) only when you ask,
  **Aa Read** shows it as text, and the part that leads deeper also has **Dive in ↓**. Mouse away = play.
  Keys: Space pause, → dive, Esc closes the card.

How it is made (`npm run prototype:zoom`, add `--fresh` to regenerate):
1. Levels: six F13 requests, 0.7–1.3 s each (`levels/`).
2. Plan: Gemini 4 Carbon (`dive` role in `labs/gemini-node/config.mjs`) writes narration, picks the part to dive into (checked
   against the parts in each SVG), the scale and a note per part (`plan.json`), ~21 s.
3. Voice: Gradium REST TTS (`https://api.gradium.ai/api/speech/tts`), ~4 s per line, plus 46 part notes in 60 s
   (`audio/`, `audio/parts/`). Gradium allows 2 concurrent requests per key; the script queues and retries.
4. Bundle: `dive.js` for the page. No key ever reaches the page.
