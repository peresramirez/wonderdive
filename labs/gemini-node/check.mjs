// Smoke test: runs live Gemini roles (and optional sandbox / image / video checks) and prints timing.
// Run default text roles: npm run gemini:check
// Run specific checks:    npm run gemini:check -- grade sandbox image video
// Run everything:         npm run gemini:check -- all
import { existsSync, readFileSync } from "node:fs";
import { MODELS, STORE } from "./config.mjs";
import { generateImage, generateVideo, runCodeExecution, runRole, runSandboxAgent } from "./client.mjs";

if (!process.env.GEMINI_API_KEY) {
  console.error([
    "GEMINI_API_KEY is not set.",
    "1. Create a key at https://aistudio.google.com/apikey",
    "2. Put it in .env:  GEMINI_API_KEY=...",
    "3. Run npm run gemini:check again.",
  ].join("\n"));
  process.exit(1);
}

const sample = "labs/examples/assets/heart.svg";
const labels = existsSync(sample)
  ? [...readFileSync(sample, "utf8").matchAll(/<text[^>]*data-role="label"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1].trim())
  : ["Left atrium", "Right ventricle", "Aorta", "Pulmonary artery"];

console.log(
  `models: live=${MODELS.live} prep=${MODELS.prep} smart=${MODELS.smart} ` +
    `image=${MODELS.image} video=${MODELS.video} sandbox=${MODELS.sandboxAgent} · store=${STORE}`,
);
console.log(`answer key from F13 (${labels.length} labels): ${labels.join(", ")}\n`);

const roleSteps = [
  ["plan", { teacherSays: "das menschliche Herz, 9. Klasse", classLanguage: "de" }],
  ["translate", { labels: labels.slice(0, 4), languages: ["de", "uk", "ar"] }],
  ["grade", {
    answerKey: "Left atrium",
    answers: [
      { playerId: "p1", text: "left atrim" },
      { playerId: "p2", text: "linker Vorhof" },
      { playerId: "p3", text: "ліве передсердя" },
      { playerId: "p4", text: "right atrium" },
      { playerId: "p5", text: "LA" },
    ],
  }],
  ["followup", {
    topic: "the human heart", schoolYear: 9, language: "de",
    missed: [{ part: "Left atrium", missedBy: "18 of 28" }, { part: "Bicuspid valve", missedBy: "15 of 28" }],
  }],
];

const extraSteps = [
  ["code", async () => {
    const r = await runCodeExecution("Use Python to compute 1337 * 42 and return only the integer.");
    return { model: r.model, ms: r.ms, summary: { text: r.text.trim() } };
  }],
  ["sandbox", async () => {
    const r = await runSandboxAgent("Run `uname -s` in bash and reply with the single output word.", { cleanup: true });
    return { model: r.agent, ms: r.ms, summary: { status: r.status, text: r.text.trim(), cleanedUp: true } };
  }],
  ["image", async () => {
    const r = await generateImage("A clean school textbook diagram style illustration of a leaf with veins on white paper");
    return { model: r.model, ms: r.ms, summary: { mimeType: r.mimeType, bytes: r.buffer?.byteLength ?? 0 } };
  }],
  ["video", async () => {
    const r = await generateVideo("A simple 2-second educational animation of a glowing pulse moving along a line on a dark background");
    return { model: r.model, ms: r.ms, summary: { mimeType: r.mimeType, bytes: r.buffer?.byteLength ?? 0 } };
  }],
];

const args = process.argv.slice(2);
const runAll = args.includes("all");
let failed = 0;

for (const [role, input] of roleSteps.filter(([r]) => !args.length || runAll || args.includes(r))) {
  try {
    const { data, ms, model } = await runRole(role, input);
    console.log(`✓ ${role} (${model}, ${ms} ms)`);
    console.log(JSON.stringify(data, null, 2).split("\n").slice(0, 24).join("\n"), "\n");
  } catch (error) {
    failed++;
    console.error(`✗ ${role}: ${error.message}\n`);
  }
}

for (const [name, fn] of extraSteps.filter(([n]) => runAll || args.includes(n))) {
  try {
    const { model, ms, summary } = await fn();
    console.log(`✓ ${name} (${model}, ${ms} ms)`);
    console.log(JSON.stringify(summary, null, 2), "\n");
  } catch (error) {
    failed++;
    console.error(`✗ ${name}: ${error.message}\n`);
  }
}

if (!args.length) {
  console.log("Tip: test Sandboxes, Images, or Video with: npm run gemini:check -- code sandbox image video");
}
process.exit(failed ? 1 : 0);
