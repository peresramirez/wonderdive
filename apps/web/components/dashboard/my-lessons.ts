import lessonHeartJson from "@/fixtures/lesson-heart.json";
import { getMyPoints } from "@/lib/api";
import { ensureSession } from "@/lib/auth";
import { isFixtureMode } from "@/lib/env";
import { getSupabaseBrowserClient } from "@/lib/supabase";
import type {
  Audience,
  LessonResponse,
  LessonStatus,
  PointsResponse,
  ShareVisibility,
  VisualStyle,
} from "@/lib/types";

export interface DashboardLessonChapter {
  idx: number;
  title: string;
}

export interface DashboardLessonItem {
  id: string;
  title: string;
  prompt: string;
  audience: Audience;
  style: VisualStyle;
  language: string;
  status: LessonStatus;
  visibility: ShareVisibility;
  shareSlug: string | null;
  chapters: DashboardLessonChapter[];
  createdAt: string | null;
  isExample?: boolean;
}

export interface MyLessonsResult {
  source: "live" | "fixture";
  lessons: DashboardLessonItem[];
  points: PointsResponse | null;
  signedIn: boolean;
  error: string | null;
}

const FIXTURE_LESSONS_STORAGE_KEY = "wonderdive:dashboard:fixture-lessons";
const HEART_FIXTURE = lessonHeartJson as unknown as LessonResponse;

export const CACHED_HEART_EXAMPLE_PLATE: DashboardLessonItem = {
  id: "demo-heart",
  title: HEART_FIXTURE.title,
  prompt: HEART_FIXTURE.prompt,
  audience: HEART_FIXTURE.audience,
  style: HEART_FIXTURE.style,
  language: HEART_FIXTURE.language,
  status: HEART_FIXTURE.status,
  visibility: HEART_FIXTURE.visibility,
  shareSlug: HEART_FIXTURE.share_slug ?? "heart-demo",
  chapters: HEART_FIXTURE.scenes.map((scene) => ({
    idx: scene.idx,
    title: scene.title,
  })),
  createdAt: null,
  isExample: true,
};

export type FeaturedDemoSlugName = "solar-system" | "dinosaurs" | "heart";

export interface CachedDemoCardItem {
  readonly demo: FeaturedDemoSlugName;
  readonly lessonId: `demo-${FeaturedDemoSlugName}`;
  readonly href: `/lesson/demo-${FeaturedDemoSlugName}`;
  readonly playHref: `/play/${FeaturedDemoSlugName}-demo`;
  readonly shareSlug: `${FeaturedDemoSlugName}-demo`;
  readonly eyebrow: string;
  readonly title: string;
  readonly lengthLabel: string;
  readonly divesLabel: string;
  readonly chaptersCount: number;
}

export const CACHED_DEMO_CARDS: ReadonlyArray<CachedDemoCardItem> = [
  {
    demo: "solar-system",
    lessonId: "demo-solar-system",
    href: "/lesson/demo-solar-system",
    playHref: "/play/solar-system-demo",
    shareSlug: "solar-system-demo",
    eyebrow: "Cached demo 01 · Astronomy",
    title: "Voyage Across the Solar System",
    lengthLabel: "3m 16s",
    divesLabel: "5 dive-ins",
    chaptersCount: 8,
  },
  {
    demo: "dinosaurs",
    lessonId: "demo-dinosaurs",
    href: "/lesson/demo-dinosaurs",
    playHref: "/play/dinosaurs-demo",
    shareSlug: "dinosaurs-demo",
    eyebrow: "Cached demo 02 · Paleontology",
    title: "Age of Dinosaurs: Anatomy to Extinction",
    lengthLabel: "3m 36s",
    divesLabel: "5 dive-ins",
    chaptersCount: 8,
  },
  {
    demo: "heart",
    lessonId: "demo-heart",
    href: "/lesson/demo-heart",
    playHref: "/play/heart-demo",
    shareSlug: "heart-demo",
    eyebrow: "Cached demo 03 · Biology",
    title: "Journey Into a Heartbeat",
    lengthLabel: "3m 09s",
    divesLabel: "5 dive-ins",
    chaptersCount: 8,
  },
];

export const DEMO_SAMPLE_PLATES: readonly DashboardLessonItem[] = [
  {
    id: "heart",
    title: "Journey Into a Heartbeat",
    prompt: "Explain how the human heart pumps blood",
    audience: "teen",
    style: "cutout",
    language: "en",
    status: "ready",
    visibility: "unlisted",
    shareSlug: "heart-demo",
    chapters: HEART_FIXTURE.scenes.map((scene) => ({
      idx: scene.idx,
      title: scene.title,
    })),
    createdAt: "2026-11-28T18:30:00.000Z",
  },
  {
    id: "heart",
    title: "Why a shorter guitar string sounds higher",
    prompt: "Why does a shorter string sound higher?",
    audience: "teen",
    style: "cutout",
    language: "en",
    status: "building",
    visibility: "private",
    shareSlug: null,
    chapters: [
      { idx: 0, title: "Plucking the open string" },
      { idx: 1, title: "Fretting halves the wavelength" },
      { idx: 2, title: "Standing waves & pitch" },
    ],
    createdAt: "2026-11-28T20:15:00.000Z",
  },
];

interface RawLessonRow {
  id: string;
  title?: string | null;
  prompt?: string | null;
  audience?: string | null;
  style?: string | null;
  language?: string | null;
  status?: string | null;
  visibility?: string | null;
  share_slug?: string | null;
  created_at?: string | null;
  scenes?: Array<{ idx?: number | null; title?: string | null }> | null;
}

function coerceAudience(raw: string | null | undefined): Audience {
  if (raw === "kid" || raw === "teen" || raw === "adult") return raw;
  return "teen";
}

function coerceStyle(raw: string | null | undefined): VisualStyle {
  if (raw === "cutout" || raw === "clips" || raw === "photo") return raw;
  return "cutout";
}

function coerceStatus(raw: string | null | undefined): LessonStatus {
  if (
    raw === "queued" ||
    raw === "building" ||
    raw === "ready" ||
    raw === "failed"
  ) {
    return raw;
  }
  return "building";
}

function coerceVisibility(raw: string | null | undefined): ShareVisibility {
  if (raw === "private" || raw === "unlisted" || raw === "public") return raw;
  return "private";
}

function sanitizeText(raw: string | null | undefined, fallback = ""): string {
  if (!raw) return fallback;
  const cleaned = raw.replace(/\p{Cc}/gu, "").trim();
  return cleaned || fallback;
}

export function mapLessonRowToItem(row: RawLessonRow): DashboardLessonItem {
  const scenes = Array.isArray(row.scenes)
    ? row.scenes
        .map((scene, fallbackIdx) => ({
          idx: typeof scene?.idx === "number" ? scene.idx : fallbackIdx,
          title: sanitizeText(scene?.title, `Chapter ${fallbackIdx + 1}`),
        }))
        .sort((a, b) => a.idx - b.idx)
    : [];

  const prompt = sanitizeText(row.prompt);
  const title = sanitizeText(row.title) || prompt || "Untitled lesson";

  return {
    id: row.id,
    title,
    prompt,
    audience: coerceAudience(row.audience),
    style: coerceStyle(row.style),
    language: sanitizeText(row.language, "en").toLowerCase(),
    status: coerceStatus(row.status),
    visibility: coerceVisibility(row.visibility),
    shareSlug: row.share_slug ? sanitizeText(row.share_slug) : null,
    chapters: scenes,
    createdAt: row.created_at ?? null,
  };
}

export function readFixtureLessons(): DashboardLessonItem[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(FIXTURE_LESSONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is DashboardLessonItem =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.title === "string"
      )
      .slice(0, 12);
  } catch {
    return [];
  }
}

export function recordFixtureLesson(entry: {
  id: string;
  prompt: string;
  audience: Audience;
  style: VisualStyle;
  language: string;
}): DashboardLessonItem[] {
  const existing = readFixtureLessons();
  const title = sanitizeText(entry.prompt, "Untitled lesson").slice(0, 120);
  const item: DashboardLessonItem = {
    id: entry.id,
    title,
    prompt: sanitizeText(entry.prompt),
    audience: entry.audience,
    style: entry.style,
    language: entry.language || "en",
    status: entry.id === "heart" ? "ready" : "building",
    visibility: entry.id === "heart" ? "unlisted" : "private",
    shareSlug: entry.id === "heart" ? "heart-demo" : null,
    chapters:
      entry.id === "heart"
        ? CACHED_HEART_EXAMPLE_PLATE.chapters
        : [{ idx: 0, title: "Opening scene" }],
    createdAt: new Date().toISOString(),
  };

  const deduped = [
    item,
    ...existing.filter((prev) => prev.title !== item.title),
  ].slice(0, 12);

  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.setItem(
        FIXTURE_LESSONS_STORAGE_KEY,
        JSON.stringify(deduped)
      );
    } catch {
      // Ignore storage quota errors
    }
  }
  return deduped;
}

export function buildPlaySharePath(shareSlug: string): string {
  return `/play/${encodeURIComponent(shareSlug)}`;
}

export function buildPlayShareUrl(shareSlug: string): string {
  const path = buildPlaySharePath(shareSlug);
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}${path}`;
  }
  return path;
}

export async function loadMyLessons(options?: {
  demoPlates?: boolean;
}): Promise<MyLessonsResult> {
  if (isFixtureMode()) {
    const stored = readFixtureLessons();
    let points: PointsResponse | null = null;
    try {
      points = await getMyPoints();
    } catch {
      points = null;
    }

    return {
      source: "fixture",
      lessons:
        options?.demoPlates && stored.length === 0
          ? [...DEMO_SAMPLE_PLATES]
          : stored,
      points,
      signedIn: false,
      error: null,
    };
  }

  try {
    const session = await ensureSession();
    const supabase = getSupabaseBrowserClient();

    const pointsPromise = getMyPoints().catch(() => null);

    if (!session || !supabase) {
      const points = await pointsPromise;
      return {
        source: "live",
        lessons: [],
        points,
        signedIn: Boolean(session),
        error: null,
      };
    }

    const { data, error } = await supabase
      .from("lessons")
      .select(
        "id, title, prompt, audience, style, language, status, visibility, share_slug, created_at, scenes(idx, title)"
      )
      .eq("owner_id", session.user.id)
      .order("created_at", { ascending: false })
      .limit(24);

    const points = await pointsPromise;

    if (error) {
      return {
        source: "live",
        lessons: [],
        points,
        signedIn: true,
        error: "Could not load your lessons right now. Try refreshing.",
      };
    }

    const rows = Array.isArray(data) ? (data as RawLessonRow[]) : [];
    return {
      source: "live",
      lessons: rows.map(mapLessonRowToItem),
      points,
      signedIn: true,
      error: null,
    };
  } catch {
    return {
      source: "live",
      lessons: [],
      points: null,
      signedIn: false,
      error: "Could not load your lessons right now. Try refreshing.",
    };
  }
}
