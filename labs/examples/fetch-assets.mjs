// Fetches the F13 pictures and Gemini translations the examples page uses, into labs/examples/assets/ (cached: existing files are kept).
// Run from big-hack-berlin/: npm run examples:assets
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { runRole } from "../gemini-node/client.mjs";

const BASE = process.env.ESPRESSO_BASE_URL ?? "https://ls-espresso-openai-yezmxbhcwq-ew.a.run.app/v1";
const KEY = process.env.ESPRESSO_API_KEY;
const OUT = "labs/examples/assets";

const pictures = [
  ["logo-microphone", "a vintage stage microphone", {}],
  ["logo-trophy", "a gold trophy cup", {}],
  ["logo-pencil", "a yellow pencil", {}],
  ["giraffe", "a giraffe", {}],
  ["heart-photo", "the human heart, labelled", { photo: true }],
  ["heart", "the human heart, labelled", {}],
  ["dragon", "a friendly dragon", { labels: true }],
];

async function f13(name, request, extra) {
  if (existsSync(`${OUT}/${name}.svg`)) return console.log(`cached  ${name}`);
  const t0 = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "espresso", messages: [{ role: "user", content: request }], ...extra }),
    signal: AbortSignal.timeout(300_000),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`${name}: ${res.status} ${body.error?.code}`);
  writeFileSync(`${OUT}/${name}.svg`, body.choices[0].message.content);
  if (body.generated_image?.image?.b64_json) writeFileSync(`${OUT}/${name}.png`, Buffer.from(body.generated_image.image.b64_json, "base64"));
  console.log(`f13     ${name} ${((Date.now() - t0) / 1000).toFixed(1)} s${body.generated_image ? " + photo" : ""}`);
}

const jobs = [];
for (const p of pictures) { jobs.push(f13(...p).catch((e) => console.error(String(e)))); await new Promise((r) => setTimeout(r, 600)); }
await Promise.all(jobs);

// Gemini: the heart's labels in the students' languages (F13 diagram labels are plain text).
if (!existsSync(`${OUT}/heart-translations.json`)) {
  const svg = readFileSync(`${OUT}/heart.svg`, "utf8");
  const labels = [...svg.matchAll(/data-role="label">([^<]+)</g)].map((m) => m[1].trim());
  const { data, ms, model } = await runRole("translate", { labels, languages: ["de", "uk", "ar", "es"] });
  writeFileSync(`${OUT}/heart-translations.json`, JSON.stringify(data, null, 2));
  console.log(`gemini  heart-translations (${model}, ${ms} ms, ${data.translations.length} entries)`);
} else console.log("cached  heart-translations");
