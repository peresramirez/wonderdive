"use client";

export type PreviewSpecimenKey = "heart" | "photosynthesis" | "gears";

export interface StagePreviewCardProps {
  specimen: PreviewSpecimenKey;
}

const SPECIMEN_META: Record<
  PreviewSpecimenKey,
  {
    levelTag: string;
    title: string;
    scaleRange: string;
    partsCount: string;
    checkpointXp: string;
    callouts: [string, string];
  }
> = {
  heart: {
    levelTag: "FIELD NOTE 01 · ANATOMY DIVE",
    title: "Chambered pump → ATP spark",
    scaleRange: "1.7 m → 1.5 nm",
    partsCount: "46 named parts",
    checkpointXp: "+20 XP",
    callouts: ["Aorta", "Left ventricle"],
  },
  photosynthesis: {
    levelTag: "FIELD NOTE 02 · BOTANY DIVE",
    title: "Sunlit leaf → Thylakoid stack",
    scaleRange: "8 cm → 0.5 µm",
    partsCount: "34 named parts",
    checkpointXp: "+20 XP",
    callouts: ["Stoma", "Chloroplast"],
  },
  gears: {
    levelTag: "FIELD NOTE 03 · MECHANICS DIVE",
    title: "Chainring torque → Tooth mesh",
    scaleRange: "48T → 16T (3.0×)",
    partsCount: "28 named parts",
    checkpointXp: "+20 XP",
    callouts: ["Drive ring", "Rear cog"],
  },
};

export function inferSpecimenFromText(text: string): PreviewSpecimenKey {
  const lower = text.toLowerCase();
  if (
    lower.includes("photo") ||
    lower.includes("leaf") ||
    lower.includes("plant") ||
    lower.includes("chloroplast")
  ) {
    return "photosynthesis";
  }
  if (
    lower.includes("gear") ||
    lower.includes("bike") ||
    lower.includes("bicycle") ||
    lower.includes("torque") ||
    lower.includes("chain")
  ) {
    return "gears";
  }
  return "heart";
}

export function StagePreviewCard({ specimen }: StagePreviewCardProps) {
  const meta = SPECIMEN_META[specimen];

  return (
    <aside
      aria-hidden="true"
      className="fg-sheet-card select-none p-3.5"
    >
      {/* Notebook specimen header */}
      <div className="mb-2.5 flex items-center justify-between gap-2 px-0.5">
        <span className="font-label text-[11px] font-semibold uppercase tracking-[0.07em] text-fg-forest">
          {meta.levelTag}
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-fg-control border border-fg-line bg-fg-paper px-2 py-0.5 font-label text-[11px] tabular-nums text-fg-muted">
          <span className="h-1.5 w-1.5 rounded-full bg-fg-forest" />
          {meta.scaleRange}
        </span>
      </div>

      {/* Ivory F13 vector specimen sheet */}
      <div className="relative aspect-[16/10] w-full overflow-hidden rounded-fg-control border border-fg-line bg-fg-paper text-fg-ink">
        {specimen === "heart" && (
          <svg
            viewBox="0 0 360 225"
            className="h-full w-full"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M24 24h10M24 24v10M336 24h-10M336 24v10M24 201h10M24 201v-10M336 201h-10M336 201v-10"
              stroke="#23362d"
              strokeOpacity="0.22"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
            {/* Aortic arch */}
            <path
              d="M158 76C158 46 196 38 206 64C211 76 208 92 204 102"
              stroke="#a43e2f"
              strokeWidth="12"
              strokeLinecap="round"
            />
            <path
              d="M158 76C158 46 196 38 206 64C211 76 208 92 204 102"
              stroke="#23362d"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
            {/* Superior vena cava */}
            <path
              d="M136 56V96"
              stroke="#3b6ea8"
              strokeWidth="11"
              strokeLinecap="round"
            />
            {/* Main chamber silhouette */}
            <path
              d="M126 96C106 102 98 128 110 152C124 180 162 196 184 202C206 194 242 168 246 134C249 106 228 88 202 90C188 91 178 98 172 106C164 97 144 91 126 96Z"
              fill="#a43e2f"
              fillOpacity="0.16"
              stroke="#23362d"
              strokeWidth="2.6"
              strokeLinejoin="round"
            />
            {/* Left ventricle muscular wall highlight */}
            <path
              d="M180 116C198 112 224 120 222 144C220 166 196 183 182 188C176 172 174 138 180 116Z"
              fill="#e8bb60"
              fillOpacity="0.72"
              stroke="#23362d"
              strokeWidth="2.2"
            />
            <circle
              cx="198"
              cy="150"
              r="16"
              stroke="#245642"
              strokeWidth="2"
              strokeDasharray="4 3"
            />
            {/* Callout leader lines */}
            <path
              d="M196 52L244 40H314"
              stroke="#23362d"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
            <circle cx="196" cy="52" r="3" fill="#23362d" />
            <rect
              x="246"
              y="24"
              width="66"
              height="20"
              rx="6"
              fill="#245642"
            />
            <text
              x="279"
              y="38"
              textAnchor="middle"
              fill="#fffdf4"
              fontSize="10"
              fontWeight="700"
              fontFamily="var(--fg-label)"
            >
              {meta.callouts[0]}
            </text>

            <path
              d="M204 152L246 168H332"
              stroke="#23362d"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
            <circle cx="204" cy="152" r="3.5" fill="#245642" />
            <rect
              x="236"
              y="154"
              width="98"
              height="22"
              rx="6"
              fill="#e8bb60"
              stroke="#245642"
              strokeWidth="1.5"
            />
            <text
              x="285"
              y="168"
              textAnchor="middle"
              fill="#245642"
              fontSize="10"
              fontWeight="800"
              fontFamily="var(--fg-label)"
            >
              {meta.callouts[1]}
            </text>
          </svg>
        )}

        {specimen === "photosynthesis" && (
          <svg
            viewBox="0 0 360 225"
            className="h-full w-full"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M24 24h10M24 24v10M336 24h-10M336 24v10M24 201h10M24 201v-10M336 201h-10M336 201v-10"
              stroke="#23362d"
              strokeOpacity="0.22"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
            <path
              d="M54 38L98 74M74 30L114 68"
              stroke="#a43e2f"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeDasharray="5 4"
            />
            <path
              d="M78 158C96 86 168 52 262 66C244 138 184 182 96 176C86 175 80 167 78 158Z"
              fill="#245642"
              fillOpacity="0.18"
              stroke="#23362d"
              strokeWidth="2.6"
              strokeLinejoin="round"
            />
            <path
              d="M74 166C134 134 196 102 256 68M138 132L126 98M174 113L164 80M156 123L192 142"
              stroke="#23362d"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <ellipse
              cx="194"
              cy="112"
              rx="26"
              ry="16"
              fill="#e8bb60"
              fillOpacity="0.8"
              stroke="#23362d"
              strokeWidth="2"
            />
            <path
              d="M182 112h24M186 106h16M186 118h16"
              stroke="#23362d"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <path d="M126 156L92 184H34" stroke="#23362d" strokeWidth="1.5" />
            <rect x="30" y="172" width="60" height="20" rx="6" fill="#245642" />
            <text
              x="60"
              y="186"
              textAnchor="middle"
              fill="#fffdf4"
              fontSize="10"
              fontWeight="700"
              fontFamily="var(--fg-label)"
            >
              {meta.callouts[0]}
            </text>

            <path d="M216 116L252 148H332" stroke="#23362d" strokeWidth="1.6" />
            <rect
              x="240"
              y="136"
              width="92"
              height="22"
              rx="6"
              fill="#e8bb60"
              stroke="#245642"
              strokeWidth="1.5"
            />
            <text
              x="286"
              y="150"
              textAnchor="middle"
              fill="#245642"
              fontSize="10"
              fontWeight="800"
              fontFamily="var(--fg-label)"
            >
              {meta.callouts[1]}
            </text>
          </svg>
        )}

        {specimen === "gears" && (
          <svg
            viewBox="0 0 360 225"
            className="h-full w-full"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M24 24h10M24 24v10M336 24h-10M336 24v10M24 201h10M24 201v-10M336 201h-10M336 201v-10"
              stroke="#23362d"
              strokeOpacity="0.22"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
            <path
              d="M118 82L242 62C272 58 294 82 294 114C294 146 270 168 242 164L118 144C98 140 86 126 86 113C86 100 98 86 118 82Z"
              stroke="#23362d"
              strokeWidth="3"
              strokeDasharray="7 4"
            />
            <circle
              cx="118"
              cy="113"
              r="24"
              fill="#fffdf4"
              stroke="#23362d"
              strokeWidth="2.4"
            />
            <circle cx="118" cy="113" r="8" fill="#23362d" />
            <circle
              cx="240"
              cy="113"
              r="42"
              fill="#e8bb60"
              fillOpacity="0.72"
              stroke="#23362d"
              strokeWidth="2.6"
            />
            <circle
              cx="240"
              cy="113"
              r="22"
              fill="#fffdf4"
              stroke="#23362d"
              strokeWidth="2"
            />
            <path
              d="M240 113L276 144"
              stroke="#23362d"
              strokeWidth="5"
              strokeLinecap="round"
            />
            <path d="M118 89L88 48H32" stroke="#23362d" strokeWidth="1.5" />
            <rect x="28" y="36" width="72" height="20" rx="6" fill="#245642" />
            <text
              x="64"
              y="50"
              textAnchor="middle"
              fill="#fffdf4"
              fontSize="10"
              fontWeight="700"
              fontFamily="var(--fg-label)"
            >
              {meta.callouts[1]}
            </text>

            <path d="M268 82L292 46H334" stroke="#23362d" strokeWidth="1.6" />
            <rect
              x="248"
              y="32"
              width="86"
              height="22"
              rx="6"
              fill="#e8bb60"
              stroke="#245642"
              strokeWidth="1.5"
            />
            <text
              x="291"
              y="46"
              textAnchor="middle"
              fill="#245642"
              fontSize="10"
              fontWeight="800"
              fontFamily="var(--fg-label)"
            >
              {meta.callouts[0]}
            </text>
          </svg>
        )}

        {/* Bottom stage caption pill */}
        <div className="pointer-events-none absolute inset-x-2.5 bottom-2 flex items-center justify-between gap-2">
          <span className="rounded-fg-control border border-fg-line bg-fg-sheet/95 px-2.5 py-0.5 font-label text-[10px] font-semibold text-fg-ink">
            Interactive F13 vector · live plates inside lesson
          </span>
          <span className="rounded-fg-control border border-fg-forest bg-fg-ochre px-2 py-0.5 font-label text-[10px] font-bold text-fg-forest">
            {meta.checkpointXp}
          </span>
        </div>
      </div>

      {/* Footer caption */}
      <div className="mt-2.5 flex items-center justify-between gap-2 px-0.5 text-xs text-fg-muted">
        <span className="truncate font-semibold text-fg-ink">{meta.title}</span>
        <span className="shrink-0 font-label text-[11px] text-fg-muted">
          {meta.partsCount}
        </span>
      </div>
    </aside>
  );
}
