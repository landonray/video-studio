# Video-Studio-Runner

The project Mission Control runs Video Studio's video jobs in. **Do not edit here.** The source lives in the Video Studio repo under `runner/`; run `scripts/sync-runner.sh` there to update this copy.

- `CLAUDE.md`: the rules every job session follows
- `.claude/skills/`: HyperFrames skills pinned at 0.8.92 (Apache 2.0, see `LICENSE-hyperframes`), installed at project level so every Claude account sees them
- `brands/<brand>/frame.md`: the starter house style (`example`), used only as a fallback for jobs whose BRIEF.md has no `brand_dir:` (saved brands live in the app's database and are copied into each job folder); `brands/<brand>/captions.json`: caption font, colours and common transcription fixes (e.g. "Acmee" → "Acme") for shorts
- `scripts/shorts.mjs`: webinar → captioned vertical shorts on HyperFrames (transcribe, peek, cut, contact sheet). Speaker framing crops to 9:16; slides framing keeps the whole frame over a blurred copy
- `scripts/narrated-slides.mjs`: deck + talk track → narrated video
- `scripts/voice.mjs`: every ElevenLabs narration (narrated slides import it; explainers run `voice.mjs explainer`). Sends the brief's `voice_settings` and `voice_direction` tag, keeps the tag out of the word timings
- `fonts/`: Inter (SIL Open Font License, see `LICENSE-Inter.txt`), used by the shorts captions

The pinned skill set is a subset of the HyperFrames 0.8.92 release. `embedded-captions` (same release) is deliberately **not** included: it needs subject-matting models and per-job npm installs and leaves the footage untouched, while shorts need a reframe; the captions are rendered by `scripts/shorts.mjs` following media-use's captions guide instead.
