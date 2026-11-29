# Wonderdive · Javier’s stage copy

Javier speaks only the paragraphs. Brackets are silent cues. The two architecture diagrams are answers you can show after inviting questions; if the room needs more Q&A time, skip them with **End** or **Skip to QR**. Reserve the last ten seconds for the invitation.

### 1 · 0:00–0:15 · Opening quote
I would like to start with this quote, often attributed to Albert Einstein: “Everybody is a genius. But if you judge a fish by its ability to climb a tree, it will live its whole life believing that it is stupid.”

### 2 · 0:15–0:30 · Pain to vision
Pain: our education system teaches everyone the same way. Realization: each of us learns differently. Vision: AI can now teach every person their own way.

### 3 · 0:30–0:48 · People learn differently
People learn differently. Some of us are visual learners; others are readers, listeners, or hands-on doers. One-size-fits-all lessons teach in a single way and leave many behind.

### 4 · 0:48–1:11 · Neurodivergent learners
That matters even more for neurodivergent learners. Published reviews report benefits from specific visual, interactive, and video-modeling methods for autism, intellectual disability, ADHD, and dyslexia, while evidence for dyscalculia, dyspraxia, DLD, and dysgraphia is still early. The takeaway is simple: adapt teaching to the learner instead of one way for everyone.

### 5 · 1:11–1:31 · Your question
That is why we built Wonderdive. Ask, “What happens to a spinal disc when you bend?”—or upload a PDF, photo, or voice note—and Wonderdive turns it into an interactive video lesson that plays like a game, with a voice agent you can ask anything, which answers out loud and uses tools to dive in, navigate, and build new dive-ins for you.

### 6 · 1:31–1:49 · Research and plan
So, how does it work? Tavily finds grounded sources. While Gemini plans the scenes by complexity, we warm a Google DeepMind sandbox to check the animations.

### 7 · 1:49–2:06 · Draw the scene
F13 draws the lower back as a vector plate with named parts, colored by meaning. Then Gemini writes the code that makes those parts move.

### 8 · 2:06–2:30 · Build the blocks
We stream short video blocks with Gradium voice-over. Our build-ahead ETA model unlocks Play only when playback can stay ahead of generation—holding calmly if it ever catches up.

### 9 · 2:30–2:48 · Ask the voice agent
Hover or tap the gold part. The lesson pauses for our voice agent for Q&A with tool use. Gradium transcribes your question, Google ADK and Gemini answer out loud or call tools—create_dive_in, navigate, answer_about_part, search_sources, or ask_clarification—and Gradium speaks the reply.

### 10 · 2:48–3:01 · Dive in
Want to see inside? Ask for a new dive-in and keep watching while we draw and verify that new view in the background.

### 11 · 3:01–3:21 · Where it fits
The new scene joins at the next chapter break, never cutting a scene in half. Watch the bonus, then return right to the main story. Let me show you.

### 12 · 3:21–4:06 · Play the demo
[Click the 16:9 video to play `/pitch/wonderdive-demo-45s.mp4` (narrated with Gradium’s Harper voice) while the five key-feature bullets stay visible on the left.]

### 13 · 4:06–4:21 · Any questions?
That’s Wonderdive—adapting every lesson to how you learn. Any questions?

### 14 · 4:21–4:42 · System overview
Gradium transcribes your question live. FastAPI runs our Google ADK and Gemini voice agent for Q&A and tool use—answering about any part or calling create_dive_in, navigate, answer_about_part, search_sources, and ask_clarification—and Gradium speaks the reply aloud. Supabase Realtime signals when each block is ready.

### 15 · 4:42–5:06 · Scene workers
Tavily finds sources while Gemini plans. F13 draws named vector parts and Gradium narrates. Gemini writes motion checked in a Google DeepMind sandbox before the player receives each playable block.

### 16 · 5:06–5:16 · Try it yourself
Try it yourself. Scan the code and ask your own question.

### Before you present (not spoken)
- On the demo slide (`#12`), click **▶ Play 45 s** (or the video controls) to play `/pitch/wonderdive-demo-45s.mp4`, or use **Notes → Choose video** for a local file override.
- Offline via `file://`? Use **Notes → Choose video** for a local MP4 or open `/lesson/demo-solar-system`, `/lesson/demo-dinosaurs`, or `/lesson/demo-heart`.
- Visual cues: open on the quote (`#1`), build pain → realization → vision (`#2`), then walk through four learning modes (`#3`) and verified research summary (`#4`) before introducing Wonderdive (`#5`).
- Cue card: **Quote → pain to vision → people learn differently → neurodivergent learners → your question → agents plan → F13 draws → blocks stream → ask guide → dive in → where it fits → demo → Q&A → system → scene workers → try it yourself.**
