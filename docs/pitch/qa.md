# Q&A · answers Javier can give in one breath

| If they ask… | Say… | Point to… |
|---|---|---|
| What makes F13 necessary? | “It gives me shapes with names, not a flat picture. When you point here, the guide knows which part you mean.” | Disc’s soft centre |
| Is this a generated MP4? | “No. The player puts together vector art, voice, captions and motion in short blocks. That’s why you can ask about a part.” | Workflow diagram |
| Why not wait for the whole lesson? | “I want you to start watching while the rest builds. We start with about fifteen seconds of content ready **in order**.” | Buffer diagram |
| Is that a fifteen-second wait? | “No, that’s how much teaching is ready. Wall-clock time depends on the workers and providers.” | Player queue |
| What if generation is slow? | “The picture stays and the player says the next block is building. The voice can pause.” | Buffer diagram |
| What happens when I speak? | “Gradium turns your question into text. Gemini writes an answer about the part you tapped, and Gradium turns that text back into speech.” | Ask the guide · voice path |
| Who decides where the new drawing goes? | “The design gives the AI the outline, your playhead and the bonus topic to suggest a break. The player uses an upcoming scene boundary or the end, never cutting a scene in half.” | Where it fits · illustrated placement; not live AI telemetry |
| What runs on Google Cloud? One sandbox per block? | “Gemini writes the motion. When remote checks are on, we run that code in a Gemini Managed-Agent sandbox on Google Cloud before publishing the block. We reuse one sandbox per lesson.” | Drawing and motion; scene workers |
| What is actually live here? | “The spine example uses real F13 art and prepared Gradium audio. The bonus build and leaderboard in the landing walkthrough are illustrated, not live.” | Demo label |
| Can friends join without signing up? | “Yes, that’s the nickname flow. Underneath, the app needs an anonymous identity to record points. The standalone sample leaderboard is local.” | Play-by-slug route |
| How are points earned? | “A correct checkpoint earns its base points; consecutive correct answers earn a bonus. A miss points you back to the relevant moment.” | Checkpoint and score ledger |
| How do you handle keys and generated code? | “Provider keys stay on the server. The browser gets single-use voice tokens. Generated SVG is sanitized, and motion runs in an isolated frame.” | Architecture and security docs |
| What about safety and correctness for kids? | “Sources and replay make an answer easier to inspect; they don’t guarantee correctness. I’m showing a learning prototype, not a validated classroom product.” | Sources; cached lesson |
| Does it improve learning? | “I haven’t measured learning gains yet. I’d compare recall after the same lesson with and without the interactive drawing.” | Learning impact |

If unsure: **“I don’t know yet. I’d rather check that in the actual build than guess.”** Aikido is a repository security check, not a live lesson provider. Only claim scan findings or fixes with final evidence.
