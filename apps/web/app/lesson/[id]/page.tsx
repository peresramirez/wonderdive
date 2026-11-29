import { PlayerConfigProvider } from "@/components/player";
import { LessonShell } from "@/components/shell/LessonShell";
import { VoiceLayer } from "@/components/voice/VoiceLayer";
import "../lesson-brand.css";

export default async function LessonPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <PlayerConfigProvider showInfoCard={false}>
      <div className="lesson-field-guide">
        <LessonShell lessonId={id} />
        <div id="lesson-overlays">
          <VoiceLayer lessonId={id} />
        </div>
      </div>
    </PlayerConfigProvider>
  );
}
