import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function readUtf8(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

test("README stays minimalist, highlights voice agent for Q&A + tool use, and points to commented .env.example", () => {
  const readme = readUtf8("README.md");
  const lines = readme.split("\n");
  assert.ok(lines.length <= 185, `Expected minimalist README <= 185 lines, got ${lines.length}`);

  assert.match(readme, /docs\/branding\/assets\/wordmark-dark\.svg/);
  assert.match(readme, /docs\/branding\/assets\/wordmark-light\.svg/);
  assert.match(readme, /apps\/web\/public\/brand\/screenshots\/lesson-field-guide-hero\.gif/);
  assert.match(readme, /docs\/partner-tech\.md/);

  // Voice agent for Q&A + tool use prominence + official 2-min Vimeo link + 3 featured live demo URLs
  assert.match(readme, /https:\/\/vimeo\.com\/1250995306(?![?&])/);
  assert.ok(!/vimeo\.com\/1250995306\?share=/.test(readme), "README must not include Vimeo share tracking params");
  const demoDoc = readUtf8("docs/demo.md");
  assert.match(demoDoc, /https:\/\/vimeo\.com\/1250995306(?![?&])/);
  assert.match(readme, /https:\/\/wonderdive\.vercel\.app\/lesson\/demo-solar-system/);
  assert.match(readme, /https:\/\/wonderdive\.vercel\.app\/lesson\/demo-dinosaurs/);
  assert.match(readme, /https:\/\/wonderdive\.vercel\.app\/lesson\/demo-heart/);
  assert.match(readme, /\*\*voice agent\*\* you can ask anything, which answers (your questions )?out loud and uses tools/i);
  assert.match(readme, /\*\*Voice agent:\*\*.*Q&A with tool use/);
  assert.match(readme, /The brain of our \*\*voice agent for Q&A and tool use\*\*:/);
  assert.match(readme, /Powers our real-time \*\*voice agent for Q&A and tool use\*\*:/);
  assert.match(readme, /Harper/);
  assert.match(readme, /docs\/assets\/aikido-scan-2026-11-29\.png/);
  assert.match(readme, /Aikido, 29 Nov 2026: findings before the re-scan picked up the fix/);
  for (const toolName of [
    "create_dive_in",
    "navigate",
    "answer_about_part",
    "search_sources",
    "ask_clarification",
  ]) {
    assert.ok(readme.includes(toolName), `README.md missing voice-agent tool ${toolName}`);
  }

  // Minimalist Run it locally: links .env.example instead of listing every env var inline
  assert.match(
    readme,
    /Copy \[`\.env\.example`\]\(\.env\.example\) to `\.env` and fill in the keys \(every variable is explained in \[`\.env\.example`\]\(\.env\.example\)\)\./
  );
  assert.ok(!readme.includes("SUPABASE_DB_PASSWORD"), "README should delegate env var catalog to .env.example");
  assert.match(readme, /## How we use each technology/);

  for (const svgRel of [
    "docs/branding/assets/wordmark-light.svg",
    "docs/branding/assets/wordmark-dark.svg",
  ]) {
    const svg = readUtf8(svgRel);
    assert.match(svg, /<svg\b[^>]*viewBox=/);
    assert.ok(!svg.includes("__STYLUS__"), `${svgRel} must not contain __STYLUS__ placeholder`);
  }

  // Verify .env.example is grouped by service, every variable has an explanatory comment right above it, and no secrets exist
  const envExample = readUtf8(".env.example");
  for (const groupHeader of [
    "1. F13 Espresso",
    "2. Google Gemini, DeepMind Sandboxes & Google ADK 2.0",
    "3. Gradium",
    "4. Tavily",
    "5. Supabase",
    "6. Web (`apps/web`) & CORS",
    "7. Feature flags",
    "NEXT_PUBLIC_API_BASE_URL",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "GEMINI_MODEL_AGENT",
    "FLAG_ADK_AGENT",
  ]) {
    assert.ok(envExample.includes(groupHeader), `.env.example missing ${groupHeader}`);
  }

  const envLines = envExample.split("\n");
  let activeVarCount = 0;
  for (let i = 0; i < envLines.length; i++) {
    const m = envLines[i].match(/^(?:#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!m) continue;
    const [, varName, rawVal] = m;
    if (!envLines[i].startsWith("#")) activeVarCount++;
    assert.ok(
      i > 0 && envLines[i - 1].startsWith("# "),
      `.env.example variable ${varName} on line ${i + 1} must have a comment on the preceding line`
    );
    if (/(KEY|PASSWORD|SECRET)$/.test(varName)) {
      assert.equal(rawVal.trim(), "", `.env.example secret variable ${varName} must stay blank`);
    }
  }
  assert.ok(activeVarCount >= 15, `Expected >= 15 active Settings vars in .env.example, got ${activeVarCount}`);

  const mermaidBlocks = [...readme.matchAll(/```mermaid\n([\s\S]*?)```/g)];
  assert.equal(mermaidBlocks.length, 4, "Expected 4 Mermaid diagrams in README.md");
});

test("docs/partner-tech.md covers all partners and voice agent for Q&A and tool use", () => {
  const partnerDoc = readUtf8("docs/partner-tech.md");
  for (const required of [
    "F13 Espresso",
    "Google DeepMind",
    "Managed-Agent Sandboxes",
    "Google ADK 2.0",
    "Gradium",
    "Tavily",
    "Aikido",
    "colorize.py",
    "svg-colorist",
    "_access.py",
    "voice agent for Q&A and tool use",
    "create_dive_in",
    "navigate",
    "answer_about_part",
    "search_sources",
    "ask_clarification",
  ]) {
    assert.ok(partnerDoc.includes(required), `docs/partner-tech.md missing ${required}`);
  }
});

test("Pitch deck build is up to date, has 16 slides without 'future of education', animates Meet Wonderdive, verifies citations, and keeps strict inline CSP", () => {
  execFileSync(process.execPath, [path.join(repoRoot, "docs/pitch/build.mjs"), "--check"], {
    cwd: repoRoot,
    stdio: "pipe",
  });

  const pitchHtml = readUtf8("apps/web/public/pitch-deck.html");
  const slideLabels = [...pitchHtml.matchAll(/<section class="slide[^"]*"[^>]*aria-label="([^"]+)"/g)].map(
    (m) => m[1]
  );

  assert.equal(slideLabels.length, 16, `Expected 16 slides in pitch deck, got ${slideLabels.length}`);
  assert.equal(slideLabels[0], "Everybody is a genius");
  assert.equal(slideLabels[1], "Teach every person their own way");
  assert.equal(slideLabels[2], "People learn differently");
  assert.equal(slideLabels[3], "Built for neurodivergent learners too");
  assert.equal(slideLabels[4], "A question becomes a lesson");
  assert.ok(
    !slideLabels.includes("How will the future of education look?"),
    "Removed 'How will the future of education look?' slide must not appear"
  );
  assert.ok(
    !/Today, millions of curious learners still get one static page at one fixed speed\./i.test(pitchHtml),
    "Removed 'future of education' copy must not appear in pitch deck"
  );

  // Meet Wonderdive player animation elements + prefers-reduced-motion fallback
  assert.match(pitchHtml, /id="meetPlayer"/);
  assert.match(pitchHtml, /Ask about anything…/);
  assert.match(pitchHtml, /id="peekBtn"[^>]*>Create video</);
  assert.match(pitchHtml, /MEET_Q='What happens to a spinal disc when you bend\?'/);
  assert.match(pitchHtml, /class="peek-svg"[\s\S]*?pathLength="1"/);
  assert.match(pitchHtml, /<figcaption class="peek-bar">▶ Your lower back <svg class="peek-wave"/);
  assert.match(pitchHtml, /prefers-reduced-motion:reduce\)\{\.peek-prompt\{display:none!important\}/);

  assert.match(pitchHtml, /But if you judge a fish by its ability to climb a tree, it will live its whole life believing that it is stupid\./);
  assert.match(pitchHtml, /often attributed to Albert Einstein/);
  assert.match(pitchHtml, /Our education system teaches everyone the same way\./);
  assert.match(pitchHtml, /But each of us learns differently\./);
  assert.match(pitchHtml, /AI can now teach every person their own way\./);

  assert.match(pitchHtml, /Research reports benefits from specific/i);
  assert.ok(!/\bcures?\b/i.test(pitchHtml), "Deck must never claim cures");
  assert.ok(!/proven for everyone/i.test(pitchHtml), "Deck must never claim proven for everyone");
  assert.ok(!/49 preschool/i.test(pitchHtml), "Unverified '49 preschool' figure must be omitted");
  assert.match(pitchHtml, /Qi et al\. \(2018\)/);
  assert.match(pitchHtml, /Takahashi et al\. \(2025\)/);
  assert.match(pitchHtml, /Wong et al\. \(2023\)/);
  assert.match(pitchHtml, /Peters et al\. \(2019\)/);
  assert.match(pitchHtml, /adapt teaching to the learner/i);
  assert.match(pitchHtml, /<strong>voice agent<\/strong> you can ask anything, answering out loud and using tools/i);
  assert.match(pitchHtml, /Voice agent for Q&amp;A and tool use/);
  assert.match(pitchHtml, /class="demo-split"/);
  assert.equal((pitchHtml.match(/<ul class="demo-points">[\s\S]*?<\/ul>/)?.[0].match(/<li>/g) ?? []).length, 5);
  assert.ok(!pitchHtml.includes("Demo placeholder"), "Removed storyboard placeholder must not appear");
  assert.ok(!pitchHtml.includes('id="board"'), "Removed #board frame must not appear");
  assert.match(pitchHtml, /id="movie"[^>]*src="\/pitch\/wonderdive-demo-45s\.mp4\?v=2"/);
  assert.match(pitchHtml, /id="movie"[^>]*poster="\/pitch\/wonderdive-demo-45s-poster\.jpg\?v=2"/);
  assert.match(pitchHtml, /id="movie"[^>]*preload="metadata"/);
  assert.ok(!/<video id="movie"[^>]*\bhidden\b/.test(pitchHtml), "45 s demo video should be visible at 16:9 by default");
  assert.match(pitchHtml, /href="https:\/\/vimeo\.com\/1250995306"[^>]*>▶ Watch the 2-min demo</);
  assert.match(pitchHtml, /href="https:\/\/wonderdive\.vercel\.app\/lesson\/demo-dinosaurs"/);
  assert.match(pitchHtml, /href="https:\/\/wonderdive\.vercel\.app\/lesson\/demo-solar-system"/);
  assert.equal((pitchHtml.match(/class="mini-qr"/g) ?? []).length, 2);
  assert.ok(!pitchHtml.includes("aikido-scan-2026-11-29"), "Aikido screenshot belongs only in README, never in pitch deck");
  assert.ok(fs.existsSync(path.join(repoRoot, "apps/web/public/pitch/wonderdive-demo-45s.mp4")));
  assert.ok(fs.existsSync(path.join(repoRoot, "apps/web/public/pitch/wonderdive-demo-45s-poster.jpg")));

  const externalAssetRefs = [
    ...pitchHtml.matchAll(/<(?:script|link|img|image)\b[^>]*\b(?:src|href)=["'](https?:\/\/[^"']+)["']/gi),
  ];
  assert.equal(
    externalAssetRefs.length,
    0,
    `pitch-deck.html must inline all assets for strict CSP, found: ${externalAssetRefs.map((m) => m[1]).join(", ")}`
  );
});

test("All relative file links in README.md and docs/**/*.md resolve on disk", () => {
  const mdFiles = ["README.md"];
  function walkDocs(dir) {
    for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walkDocs(rel);
      else if (entry.isFile() && entry.name.endsWith(".md")) mdFiles.push(rel);
    }
  }
  walkDocs("docs");

  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  const htmlSrcRe = /\b(?:src|srcset)=["']([^"']+)["']/g;

  for (const mdRel of mdFiles) {
    const raw = readUtf8(mdRel);
    const stripped = raw.replace(/```[\s\S]*?```/g, "");
    const baseDir = path.dirname(path.join(repoRoot, mdRel));

    const targets = [
      ...[...stripped.matchAll(linkRe)].map((m) => m[1].trim()),
      ...[...stripped.matchAll(htmlSrcRe)].map((m) => m[1].trim()),
    ];

    for (const rawTarget of targets) {
      const target = rawTarget.split(/\s+/)[0].split("#")[0].split("?")[0];
      if (
        !target ||
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("mailto:") ||
        target.startsWith("data:") ||
        target.startsWith("/")
      ) {
        continue;
      }
      const resolved = path.resolve(baseDir, decodeURIComponent(target));
      assert.ok(
        fs.existsSync(resolved),
        `Broken relative link in ${mdRel}: "${rawTarget}" -> ${resolved}`
      );
    }
  }
});
