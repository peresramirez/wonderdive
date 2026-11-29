// Builds the "Journey into a heartbeat" zoom prototype:
//   1. reads the F13 levels in labs/zoom-theatre/levels/ (big → tiny) and their labelled parts,
//   2. asks Gemini (role "dive") for the narration, the part to dive into, the scale and a note per part,
//   3. voices each narration with Gradium TTS (REST) into labs/zoom-theatre/audio/,
//   4. writes labs/zoom-theatre/dive.js, the bundle index.html plays.
// Keys stay on this machine (.env). Run from big-hack-berlin/: npm run prototype:zoom   (add --fresh to redo everything)
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { runRole } from "../gemini-node/client.mjs";

const DIR = "labs/zoom-theatre";
const fresh = process.argv.includes("--fresh");
const LEVELS = [
  ["b1-body.svg", "the human circulatory system, labelled"],
  ["b2-heart.svg", "the human heart, labelled"],
  ["b3-wall.svg", "cross-section of the heart wall, labelled"],
  ["b4-cell.svg", "a cardiac muscle cell, labelled"],
  ["b5-mito.svg", "a mitochondrion, labelled"],
  ["b6-atp.svg", "the structure of an ATP molecule"],
];
const VOICE = process.env.GRADIUM_VOICE_ID ?? "Bla6SbVMczYnOhfK"; // Gradium's quick-start voice

// Labelled parts of an F13 diagram: <g data-label="slug"> with its <text> lines and an anchor <circle> on the part.
function partsOf(svg) {
  return [...svg.matchAll(/<g data-label="([^"]+)">([\s\S]*?)<\/g>/g)].map(([, slug, body]) => ({
    slug,
    text: [...body.matchAll(/>([^<>]+)<\/text>/g)].map((m) => m[1].trim()).join(" "),
  })).filter((p) => p.text);
}

const levels = LEVELS.map(([file, request]) => {
  const svg = readFileSync(`${DIR}/levels/${file}`, "utf8");
  return { file, request, svg, parts: partsOf(svg) };
});

// ── 1. Gemini plans the dive ─────────────────────────────────────────────────
let plan;
if (!fresh && existsSync(`${DIR}/plan.json`)) {
  plan = JSON.parse(readFileSync(`${DIR}/plan.json`, "utf8"));
  console.log("plan    cached");
} else {
  const { data, ms, model } = await runRole("dive", {
    language: "en",
    story: "Journey into a heartbeat: from your whole body down to the molecule that powers every beat.",
    levels: levels.map(({ file, request, parts }) => ({ file, request, parts })),
  });
  plan = data;
  // Every part Gemini names must exist in the F13 picture (one parts list is the single source of truth).
  plan.levels.forEach((l, i) => {
    const slugs = new Set(levels[i].parts.map((p) => p.slug));
    if (i < levels.length - 1 && !slugs.has(l.diveInto)) {
      console.warn(`  level ${i + 1}: diveInto "${l.diveInto}" is not a part of ${l.file}; using the first part`);
      l.diveInto = levels[i].parts[0].slug;
    }
    l.parts = (l.parts ?? []).filter((p) => slugs.has(p.slug));
  });
  writeFileSync(`${DIR}/plan.json`, JSON.stringify(plan, null, 2));
  console.log(`plan    gemini ${model} ${ms} ms: "${plan.title}"`);
}

// ── 2. Gradium voices each level ─────────────────────────────────────────────
async function tts(text, out) {
  if (!fresh && existsSync(out)) return "cached";
  const t0 = Date.now();
  for (let attempt = 1; ; attempt++) {
    const res = await fetch("https://api.gradium.ai/api/speech/tts", {
      method: "POST",
      headers: { "x-api-key": process.env.GRADIUM_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice_id: VOICE, output_format: "wav", only_audio: true }),
      signal: AbortSignal.timeout(120_000),
    });
    if (res.ok) { writeFileSync(out, Buffer.from(await res.arrayBuffer())); return `${Date.now() - t0} ms`; }
    const body = await res.text();
    // Gradium allows 2 concurrent sessions per key ("Concurrency limit exceeded"): wait and retry.
    if ((res.status === 429 || res.status >= 500 || /concurrency/i.test(body)) && attempt < 6) { await new Promise((r) => setTimeout(r, 800 * attempt)); continue; }
    throw new Error(`Gradium ${res.status}: ${body.slice(0, 200)}`);
  }
}
async function pool(items, size, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < items.length) await fn(items[next++]); }));
}
if (!process.env.GRADIUM_API_KEY) throw new Error("GRADIUM_API_KEY missing in .env");
const lines = [...plan.levels.map((l) => l.narration), plan.outro];
for (const [i, text] of lines.entries()) {
  const out = `${DIR}/audio/${i < plan.levels.length ? `level-${i + 1}` : "outro"}.wav`;
  console.log(`voice   ${out.split("/").pop()} ${await tts(text, out)}`);
}

// The assistant's voice for every part: hover a part and it explains it out loud.
mkdirSync(`${DIR}/audio/parts`, { recursive: true });
const partJobs = plan.levels.flatMap((l, i) => l.parts.map((p) => {
  const name = levels[i].parts.find((x) => x.slug === p.slug)?.text ?? p.slug;
  return { text: `${name}. ${p.note}`, out: `${DIR}/audio/parts/${i + 1}-${p.slug}.wav`, label: `${i + 1}-${p.slug}` };
}));
const t0 = Date.now();
let made = 0;
await pool(partJobs, 2, async (job) => { if ((await tts(job.text, job.out)) !== "cached") made++; });
console.log(`voice   ${partJobs.length} part notes (${made} new) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// ── 3. Bundle for the page ───────────────────────────────────────────────────
const bundle = {
  title: plan.title,
  outro: plan.outro,
  levels: plan.levels.map((l, i) => ({
    ...l, svg: levels[i].svg, audio: `audio/level-${i + 1}.wav`, request: levels[i].request,
    partAudio: Object.fromEntries(l.parts.map((p) => [p.slug, `audio/parts/${i + 1}-${p.slug}.wav`])),
  })),
  outroAudio: "audio/outro.wav",
};
writeFileSync(`${DIR}/dive.js`, `// Generated by make-dive.mjs (F13 levels + Gemini plan + Gradium audio). Do not edit by hand.\nwindow.DIVE = ${JSON.stringify(bundle)};\n`);
console.log(`bundle  ${DIR}/dive.js (${(JSON.stringify(bundle).length / 1024).toFixed(0)} KB)`);
