# Field Guide landing page

A standalone reference for the **landing page only**. It does not replace the homepage, call the API, or change the dashboard or player. The explorer draws onto transparent space by default; the original paper illustration is also available.

## Open the page

From this directory, with Python 3, `defusedxml` (`python -m pip install defusedxml` in a virtual environment), and `ffmpeg` on your path:

```sh
python source/f13-build.py
```

Open `dist/index.html` directly in a browser. `dist/paper.html` is the original-background alternative. Both work offline; no credentials or provider calls are needed. The source uses named F13 parts for the walkthrough, a local trace of the original cover for the hero, and prerecorded Gradium clips for the voice examples.

## Check the experience

1. Load the page with the pointer outside the hero. The linework should appear before color; reduced motion should show the finished illustration.
2. Open the gear inside the question field and select **Video clips**. The tour must not cover the menu.
3. In **How it works**, inspect a part, listen to its answer, and dismiss the dialog. Miss a checkpoint to see the replay, then answer correctly to earn points.
4. Try the invite and nickname sequence. The sample playground and leaderboard are local demonstrations; they do not create a lesson, persist scores, or sign in a player.

## Production handoff

- **Composer:** preserve the [existing creation flow](../../apps/web/components/create/CreatePanel.tsx), including uploads, audience/style, and errors. Route to the actual returned lesson ID. Do not ship the lab's sample submission handler.
- **Sharing and demo:** connect real share and join routes instead of the local nickname and score simulation. **Watch demo** stays disabled until there is a captioned explainer URL.
- **Dashboard:** follow the [Field Guide screen guidelines](../../docs/branding/screens.md) for the surrounding UI. Preserve the dark theatre for lesson playback, diagrams, questions, and checkpoints. The lab's sample player is not a dashboard replacement.
