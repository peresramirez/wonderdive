import type { Metadata } from "next";
import { DashboardView } from "@/components/dashboard";
import type { Audience, VisualStyle } from "@/lib/types";

export const metadata: Metadata = {
  title: "Dashboard",
  description:
    "Compose a new Wonderdive interactive lesson from a question, photo, PDF, or voice note, and revisit your Field Guide lesson plates.",
};

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{
    topic?: string | string[];
    audience?: string | string[];
    style?: string | string[];
    language?: string | string[];
    demo?: string | string[];
  }>;
}) {
  const resolved = await searchParams;
  const rawTopic = firstParam(resolved.topic);
  const rawAudience = firstParam(resolved.audience);
  const rawStyle = firstParam(resolved.style);
  const rawLanguage = firstParam(resolved.language);
  const rawDemo = firstParam(resolved.demo);

  const initialAudience: Audience | undefined =
    rawAudience === "kid" || rawAudience === "teen" || rawAudience === "adult"
      ? rawAudience
      : undefined;
  const initialStyle: VisualStyle | undefined =
    rawStyle === "cutout" || rawStyle === "photo" || rawStyle === "clips"
      ? rawStyle
      : undefined;

  return (
    <DashboardView
      initialTopic={rawTopic}
      initialAudience={initialAudience}
      initialStyle={initialStyle}
      initialLanguage={rawLanguage}
      demoPlates={rawDemo === "plates"}
    />
  );
}
