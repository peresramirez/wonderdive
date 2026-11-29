import { PlaySharedLesson } from "./PlaySharedLesson";

export default async function PlaySharedLessonPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <PlaySharedLesson slug={slug} />;
}
