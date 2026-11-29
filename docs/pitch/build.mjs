import { readFile, writeFile } from "node:fs/promises";

const here = (name) => new URL(name, import.meta.url);
const read = (name) => readFile(here(name), "utf8");
const check = process.argv.includes("--check");
async function output(path, text) {
  if (!check) return writeFile(here(path), text);
  if ((await read(path)) !== text) throw Error(`${path} is stale. Run node docs/pitch/build.mjs`);
}

const script = await read("script.md");
const stageNotes = script.split(/^### /m).slice(1).flatMap((section) => {
  const [title, ...body] = section.trim().split("\n");
  const heading = title.match(/^(\d+) · ([^·]+) · (.+)$/);
  if (!heading) return [];
  const text = body.join("\n").trim();
  return [{ time: heading[2], cue: heading[3], words: text.split(/\s+/).length, text }];
});
let html = await read("index.html");
if (stageNotes.length !== (html.match(/<section class="slide\b/g) ?? []).length) {
  throw Error("Each slide needs a matching speaker note in script.md");
}
const notesJs = `const pitchNotes = ${JSON.stringify(stageNotes).replaceAll("<", "\\u003c")};\n`;
await output("notes.js", notesJs);
for (const [tag, content] of [
  ['<link rel="stylesheet" href="deck.css">', `<style>${await read("deck.css")}</style>`],
  ['<script src="notes.js"></script>', `<script>${notesJs}</script>`],
  ['<script src="deck.js"></script>', `<script>${await read("deck.js")}</script>`],
]) {
  if (!html.includes(tag)) throw Error(`Missing source reference: ${tag}`);
  html = html.replace(tag, () => content);
}
const mime = { svg: "image/svg+xml", webp: "image/webp", png: "image/png" };
for (const [path, ext] of new Map([...html.matchAll(/(?:["'])(assets\/[\w/-]+\.(svg|webp|png))(?=["'])/g)].map(m => [m[1], m[2]]))) {
  const uri = `data:${mime[ext]};base64,${(await readFile(here(path))).toString("base64")}`;
  html = html.replaceAll(`"${path}"`, `"${uri}"`).replaceAll(`'${path}'`, `'${uri}'`);
}
await output("../../apps/web/public/pitch-deck.html", html);
