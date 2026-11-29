# F13 examples

Open `index.html` in a browser (works straight from the disk). It shows the animated logo and the game modes on real
F13 pictures:

| Example | What it shows |
|---|---|
| Logo (`logo-animated.svg`) | F13's pencil (`"a yellow pencil"`) traces itself, then slides right pulling a yellow line and revealing the wordmark. Pure SVG + CSS: drop it into a README, slide or video |
| What am I drawing? | An F13 drawing assembled part by part from its `component-N` groups; type a guess in any language |
| Name the parts | Diagram labels (`data-role="label"`) hidden behind numbered pins; reveal them in English, German, Ukrainian, Arabic or Spanish (Gemini translations) |
| Tap the part | Each drawing part names itself (`<!--wing-->`), so the game knows which shape you tapped |
| Photo reveal | `photo: true` returns a photo in the drawing's frame; wipe from drawing to photo |

Rebuild:
```bash
npm run examples:assets   # fetch F13 pictures + Gemini translations (cached in assets/)
npm run examples:build    # write assets.js and logo-animated.svg
```
F13 SVGs are sanitised before they are inserted (`safeSvg` in `index.html`), as `SECURITY.md` requires.
