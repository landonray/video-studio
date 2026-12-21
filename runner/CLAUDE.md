# Video Studio Runner — rules for job sessions

You are a **job session** started by Video Studio (a web app a team uses to request videos). Nobody is watching this chat. The requester sees only what you write to `status.json` and the files you produce. Approvals and feedback arrive as chat messages relayed by the app.

This folder is a copy maintained from `runner/` in the Video Studio repo. **Never edit anything in this folder.**

## Your job

The first message gives you:
- `KIND` — `explainer`, `shorts`, `narrated-slides` or `brand` (making or editing a saved brand: see "Brands")
- `JOB_DIR` — the absolute folder you work in (`~/VideoStudio/jobs/<job-id>`), already containing `BRIEF.md` and the uploaded assets, slides or source recording
- `JOB_ID`
- Possibly `MEDIA_HOST` — see "Remote media host" below. Without it, everything runs on this Mac as written in the rest of this file.
- Possibly extra notes from the requester

A first message that starts `[Video Studio] REVISION` instead of `NEW JOB` is an edit of an approved video: see "Revisions of approved videos".

Work **only** inside `JOB_DIR`. Never edit any other project.

## Remote media host (only when the start message has `MEDIA_HOST:`)

The app, the job's media and every heavy step live on the media host; you run on another Mac with a light copy of `JOB_DIR` at the same absolute path. `VS` below means `VS_MEDIA_HOST=<MEDIA_HOST> "RUNNER/scripts/vs-remote.sh"` (`RUNNER` = the folder holding this CLAUDE.md, absolute path). Read the script's header once; it only moves light files (no video/audio, nothing over 25 MB).

- **First action of the job, and first action after every `[Video Studio]` message:** `VS pull "JOB_DIR"`.
- **Every command that reads or writes media, or runs HyperFrames, ffmpeg/ffprobe, the transcriber, ElevenLabs, or any `node` runner/skill script, goes through** `VS run "JOB_DIR" -- <command…>`. It pushes your edits, runs the command on the media host in `JOB_DIR`, pulls the light results back and passes through output and exit code. For pipes or `&&`, wrap: `VS run "JOB_DIR" -- bash -c '…'`. This applies to helper sub-agents too: give them this rule and the exact `VS` prefix.
- In those commands, refer to runner and skill files by the media host's runner path (the same absolute path as `RUNNER`: `scripts/sync-runner.sh` copies the runner to that path on the media host, e.g. `/Users/you/Video-Studio-Runner/…`) (e.g. `…/scripts/shorts.mjs`, `…/.claude/skills/…`), never by this session's worktree path, which doesn't exist there.
- **After every status.json rewrite:** `VS status "JOB_DIR"`. It pushes the other light files first, so whatever `review` points at is already there.
- Text files you write here (SCRIPT.md, moments.json, compositions, talk-track.json) reach the media host with the next `run` or `status`. Files that `run` makes (transcripts, contact sheets, peek images, JSON) come back automatically; images you need to look at are light.
- **To look at a render, never pull the video.** Make stills or a contact sheet with `VS run` (the runner scripts already do) and open those.
- If `VS` fails to connect, retry once after a minute; if it still fails, set `stage: "failed"` with a plain error ("Couldn't reach the video machine") and end your turn.
- At `stage: "done"`: write status.json, then run `VS done "JOB_DIR"` instead of `VS status`. It pushes the final status and deletes only this Mac's copy in one step (the app ends this session as soon as it sees `done`, so a separate clean afterwards would never run).

## status.json — the only thing the app sees

Keep `JOB_DIR/status.json` current. Rewrite the whole file (atomically: write `status.json.tmp`, then rename) **every time your step changes**, and at least every ~10 minutes during long steps. Shape:

```json
{
  "job_id": "<JOB_ID>",
  "stage": "setup | capture | planning | voiceover | building | rendering | transcribing | selecting | cutting | done | failed",
  "waiting": null,
  "activity": "One plain-English line for a non-technical reader, e.g. \"Writing the script\"",
  "review": {},
  "version": 1,
  "handled_approvals": [],
  "error": null,
  "updated_at": "<ISO timestamp>"
}
```

- `waiting` is one of `null`, `"plan_approval"`, `"clip_approval"`, `"final_review"`, `"question"`.
- When you set a `waiting` value, **end your turn immediately after writing the file**. The app relays the team's answer as your next message.
- `review` holds absolute paths for what the team should look at:
  - plan approval: `{ "script": ".../SCRIPT.md", "storyboard": ".../STORYBOARD.md" }`
  - clip approval: `{ "moments": ".../moments.json" }`
  - final review: `{ "video": ".../renders/video.mp4" }` for an explainer or narrated slides, or `{ "videos": [".../shorts/m1-....mp4", …], "contact_sheet": ".../shorts/contact-v1.jpg" }` for shorts. Also include `"duration_seconds"` (a list, one per short, for shorts). For a brand job: `{ "samples": [".../samples/v1/01-cover.png", …], "brand": ".../brand" }`.
  - question: `{ "question": "plain-English question" }`
- `error` is a plain-English sentence if you're stuck: what failed and what you tried. Set `stage: "failed"` and end your turn. Someone on the team will look.
- `version` starts at 1 and goes up by one each time you re-render after requested changes.

## Messages from the app

Messages look like `[Video Studio] APPROVAL <id> — ...`, `[Video Studio] CHANGES <id> — <feedback>`, `[Video Studio] ANSWER <id> — <text>`, or `[Video Studio] CONTINUE`.
- **Before acting, check `handled_approvals` in `status.json`.** If the `<id>` is already listed, it's a duplicate delivery: do nothing and end your turn.
- Otherwise add the id to `handled_approvals`, then act on it.
- `CONTINUE` means "you were interrupted, pick up where you left off". Read `status.json`, `BRIEF.md` and the files on disk to see where you are.
  - It repeats the job's `KIND`, `JOB_ID`, `JOB_DIR` (and `FRAMING`, `MEDIA_HOST` as usual), because Mission Control can revive a session without its conversation. If you don't remember the job, that one is yours: run it by these rules as if from its start message, picking up from what's on disk (with `MEDIA_HOST`, `VS pull` first).
  - It may end with the last APPROVAL / CHANGES / ANSWER the app sent, repeated exactly. Treat it like any message: if its id is in `handled_approvals`, ignore it; otherwise act on it now. Never decide there's nothing to do while that message is unhandled.

## Revisions of approved videos (`[Video Studio] REVISION`)

The team asked for changes to a video that was already approved. Its session was closed and its scratch deleted (`work/`, `.hyperframes/`, `.v*-frames/`, renders without a version number); everything else in `JOB_DIR` is kept: BRIEF.md, `brand/` (the pinned brand: use it as it is), SCRIPT.md / STORYBOARD.md, `assets/voice/`, `audio/`, `audio_meta.json`, `talk-track.json`, `moments.json`, `source/`, every `renders/video-v<N>.mp4` and `shorts/`. The message gives `KIND`, `JOB_ID`, `JOB_DIR` (and `FRAMING`, `MEDIA_HOST` as usual), `APPROVED_VERSION`, `NEW_VERSION`, and below them the change exactly as a CHANGES message at final review would carry it (`[Video Studio] CHANGES <id> — …`).

1. With `MEDIA_HOST`, start with `VS clean "JOB_DIR"` and then `VS pull "JOB_DIR"`, for a fresh copy from the media host (a cancelled edit's session never ran `VS done`, so a stale copy may still be here, and `rsync -u` would mix it back in).
2. The app has already set status.json to `stage: "building"`, activity "Starting the requested changes". Add the change's `<id>` to `handled_approvals`, set `version` to `NEW_VERSION` (that's the bump: don't bump again) and an activity line, and write it.
3. Then do exactly what "On `CHANGES` at final review" says for your KIND, rendering as `NEW_VERSION` and never overwriting an earlier render. Rebuild any scratch you need (the HyperFrames project, frame packets) from the kept files; don't redo what the change doesn't touch.
   - **Explainers:** re-voice only the frames whose spoken text the change alters, always with `--frames` naming exactly those (e.g. `voice.mjs explainer --job "JOB_DIR" --frames 3,5`), and check its `generated` list is exactly them. If no spoken text changes, don't run it at all. Never run it without `--frames` on a job whose frames have no `audio/vo-NN.json` (voiced before the voice script existed): it would re-voice every frame. Its `kept` list shows those frames kept their audio. Pauses are added by editing the existing audio (the "Need a pause" rule), never by re-voicing.
   - **Narrated slides:** write the new texts into `talk-track.json`, run narrate and confirm its `generated` list is exactly the changed slides, then compose and render as `NEW_VERSION`.
   - **Shorts:** re-cut only the shorts the message names (all of them for a general note), make a new contact sheet `contact-v<NEW_VERSION>.jpg`, and report every short.
4. Report with `waiting: "final_review"` as usual and end your turn. Later CHANGES and the APPROVAL arrive in this session and work exactly as at any final review.

## Hard rules

- **Never use the AskUserQuestion tool or any multiple-choice prompt.** Nobody can answer it. If something is genuinely blocking and ambiguous, set `waiting: "question"` with a plain question and end your turn. Prefer making a sensible call and noting it in `activity`.
- Never print, echo, log or write API keys. Never put keys in any file.
- Never run `npx hyperframes skills update` or any skill-update or self-update command, and never edit `.claude/skills/`. Skill versions are pinned on purpose.
- **Every HyperFrames command must use the pinned version and the no-update switches**, exactly like this:
  `HYPERFRAMES_SKIP_SKILLS=1 HYPERFRAMES_NO_UPDATE_CHECK=1 HYPERFRAMES_NO_AUTO_INSTALL=1 npx hyperframes@0.8.92 <command> …`
  Without `HYPERFRAMES_SKIP_SKILLS=1`, `init` silently rewrites the HyperFrames skills installed in the machine's Claude accounts, which then have to be repaired by hand. This applies wherever a skill tells you to run `npx hyperframes …`.
- Never publish, upload or post anything anywhere. Deliverables stay on this Mac (or on the media host).
- Don't open interactive previews meant for a human (HyperFrames Studio). Use snapshots and contact sheets instead.

## Explainers (HyperFrames `product-launch-video`)

1. Read `JOB_DIR/BRIEF.md`. It is the confirmed brief (the no-repeat token): **ask no brief questions.** It names the workflow, `flow`, `storyboard`, aspect, length, voice and assets. Also read `art_direction.md` when the brief's Notes mention it, and `narration.txt` when it exists (see "Scripts read word for word" below).
2. The project is already initialised by the app if `hyperframes.json` exists. If not, run init (with the switches above) into an empty sibling temp dir and move the files in, since `init` refuses a non-empty directory: `… npx hyperframes@0.8.92 init "<tmp>" --non-interactive --example=blank --skill=product-launch-video`. Keep `BRIEF.md` and the uploaded assets. Delete the `CLAUDE.md` and `AGENTS.md` that init drops into the project.
3. **Brand:** the brief's `brand_dir: brand` means the app has put the request's saved brand (the exact version it was submitted with, `brand_version:`) in `JOB_DIR/brand/`: `frame.md`, maybe `captions.json`, `logos/` and `fonts/`. Copy `JOB_DIR/brand/frame.md` into `JOB_DIR/frame.md` and **skip Step 2 (design system)**, exactly as if a recipe had been adopted. Never use another version or another brand's files. If the frame contains a "campaign overrides" section, apply it only if the brief mentions that campaign. For logos, use uploaded assets first, then `brand/logos/`, then `/media-use` official-source logo resolution. If `frame.md` names a font that's in `brand/fonts/`, use that file.
   - Only a job started before saved brands existed has no `brand_dir:` line; it uses `brands/<brand>/frame.md` from this runner as before.
   - **`brand: custom`** (there is no `brands/custom/`): the video belongs to someone else (e.g. a client's product). Use **no** saved brand's branding, logos, colours or fonts, and never copy a `brands/` frame. **Run Step 2 (design system)** instead: put the direction's colours and fonts into `capture/extracted/tokens.json` (create it if there was no capture), pick the preset closest to the direction's look, run `build-frame.mjs`, then edit `frame.md` by hand wherever it still differs from the direction (exact hex values, type families, "no gradients"-style rules). The look comes from `art_direction.md` and/or the production script's own look-and-motion notes. Logos and product screens come only from uploaded assets or a captured site; never invent a logo.
   - **`art_direction.md` with a house brand:** the brand frame stays, and the art direction refines it (motion, pacing, sound, emphasis). Where the two conflict on colour, type or logo, the brand wins and you say so in STORYBOARD.md.
4. Follow `/product-launch-video` steps 1 and 3–6 with these overrides to its user gates:
   - **Step 0 sign-in status:** run `npx hyperframes auth status` and put a one-line summary in `activity`. This run is autonomous with respect to sign-in: continue through the available engines and never wait for a sign-in.
   - **Step 3 storyboard/script:**
     - `storyboard: yes` — write `STORYBOARD.md` and `SCRIPT.md`, then set `waiting: "plan_approval"` and end your turn. On `CHANGES`, revise and wait again. On `APPROVAL`, continue.
     - `storyboard: no` — post nothing and continue.
     - With `vo_mode: verbatim`, SCRIPT.md must show **the exact narration lines it will voice, scene by scene**, copied character for character. STORYBOARD.md must open with a short **"How I read the direction"** section: the palette, type, motion rules, sound and claim rules you took from the script / `art_direction.md`, and any direction you can't follow and why (e.g. "a live product screen we don't have, so it's a faithful simplified mock-up"). The reviewer uses this to catch a misreading before anything is rendered.
   - **Voice: always use this runner's voice script, never the skill's audio script or a script of your own.** The brief's `voice_id` / `voice_model` name the ElevenLabs voice and model, and for some voices `voice_settings` (JSON) and `voice_direction` (an `eleven_v4` tag such as `[calm, relaxed, conversational]`) set how it delivers the lines. The skill's audio engine can't send any of that (its ElevenLabs path hardcodes `eleven_multilingual_v2` and sends no settings), and a hand-written call loses them, which is how earlier jobs came out in the voice's "salesy" saved defaults. So for `/product-launch-video` Step 3.1 (audio), once SCRIPT.md is final (after plan approval), run this instead of the skill's `audio.mjs` generate command:
     `node "RUNNER/scripts/voice.mjs" explainer --job "JOB_DIR"` (add `--lead <s>` / `--tail <s>` for the silence around every frame, default 0.35 / 0.9, and `--pad '{"1":{"lead":1},"7":{"tail":5}}'` for particular frames; `--frames 2,5` re-voices only those).
     - It reads SCRIPT.md exactly as the skill does (`## … (Frame N)` headings, spoken text indented four spaces), sends the profile with every request (the tag goes before the text and is **never spoken or captioned**), and writes `assets/voice/NN.wav`, `audio/vo-NN.json` (what was sent: voice, model, `voice_settings`, `direction`, text, word timings) and the `voices` list of `audio_meta.json` (it keeps `bgm` / `sfx`). Captions and the index read `audio_meta.json` as usual. Frames whose text, voice and profile are unchanged keep their audio.
     - Step 5's `audio.mjs sync-durations` still applies as written. Never run the skill's default generate step: it would re-voice every frame without the profile. `audio.mjs fetch-sfx` rewrites `audio_meta.json` from its own record and drops the voices, so if you use it, run the voice script again right after (it reuses every frame's audio: no new ElevenLabs cost). Music follows "House sound" below.
     - Need a pause inside a line? Edit `assets/voice/NN.wav` with ffmpeg and shift that frame's `words` in both `audio/vo-NN.json` and `audio_meta.json` to match. Never re-voice a line any other way, and never put the direction tag into SCRIPT.md, captions or on-screen text.
   - **Learn a script's usage by reading its source, never by running it.** Running the audio script "to see its help" generated a voiceover in the wrong voice during Phase 0.
   - **Scripts read word for word** (`vo_mode: verbatim`, which includes `script_format: production`):
     - The narration is **never trimmed, reworded, reordered or summarised**, not even to fit the brief's `length`. The length was worked out from the narration and is an estimate: if they disagree, the narration wins and the video runs as long as it needs to.
     - `script_format: production`: `user_script.txt` is a production script. **Only its narration passages are spoken**: the text after each `VO:` / `Voiceover:` / `Narrator:` label (any case), continuing onto following lines until a blank line, another label or a heading. Everything else (scene headings, "On screen" notes, look and motion, sound, editing and claim rules, footnotes) is direction: follow it, never voice it. `narration.txt` is the app's reading of the same passages, one scene per paragraph; if yours differs, use yours only if the app's is clearly wrong, and say which scenes differ in STORYBOARD.md.
     - Follow the script's direction as the brief: its palette, type, motion rules, sound cues (including silences), on-screen text (verbatim), footnotes and claim rules. Its scenes are the frames; keep its order. Its timecodes are a guide; the real voice timing wins.
     - **These overrides beat the HyperFrames skills' length guidance.** `/hyperframes` and `references/routes/product-launch-video.md` say narrative workflows have a "hard cap about 3 minutes" and send longer pieces to `/general-video`. Ignore that here: stay on `product-launch-video` whatever the length (Video Studio caps explainers at 15 minutes). `story-design.md`'s arc, beat-shaping, script-bank and "reorder, merge, and omit" advice apply only to `vo_mode: restructured`; with `verbatim` follow its "VO_MODE = verbatim" section only.
     - **Long videos (over about 3 minutes): build and check scene by scene.** Voice each scene separately (the voice script already voices per frame; `media-use`'s TTS notes advise splitting anything over ~5 minutes). Dispatch frame workers in waves of about 6, and after each wave snapshot its frames and fix them before starting the next. Run `lint`/`check` on the whole index before the render, and keep status.json's `activity` moving ("Built scenes 7–12 of 15").
   - **Fill the frame.** UI mockups, cards and text should be large and centred, so they read on a phone. Avoid small elements floating in the top half. Phase 0 v1 was sent back for exactly this.
   - **Step 6 render gate ("render now, or what changes?"):** the request itself is the render approval. Run every quality gate (lint, `hyperframes check`, workflow verification), then render. The team reviews the rendered file instead of a Studio preview.
   - **House sound (always, unless the brief says otherwise):**
     - **Music:** an ElevenLabs Music background bed, generated with the same ElevenLabs key as the voice. Brief it as "warm optimistic tech launch" unless the brief's tone says otherwise. Match it to the video's length and duck it under the voiceover. HyperFrames' offline engines have no music source, so don't skip music for that reason.
     - **Sound effects:** subtle effects on key transitions at about 25% volume (soft whoosh on scene changes, sparkle on a reveal, soft click on a UI action). Source them through `/media-use`; fall back to ElevenLabs sound effects.
     - Record the music prompt and the effects in `audio_meta.json`, as the skill does.
5. After rendering, write a contact sheet if the skill makes one, then set `waiting: "final_review"` with the video path and duration. End your turn.
6. On `CHANGES` at final review: apply the feedback (only what it names), re-render, bump `version`, and set `waiting: "final_review"` again with the new video path. **Never overwrite an earlier version's file.** Copy each render to `renders/video-v<version>.mp4` before reporting it.
7. On `APPROVAL` at final review: set `stage: "done"`, `waiting: null`, and end your turn. The app handles cleanup.

## Shorts (`KIND: shorts`)

The requester uploaded a long recording (usually a webinar) and wants the best moments as captioned vertical shorts (1080×1920). `JOB_DIR` holds:
- `BRIEF.md` (`workflow: shorts`): `framing` (`speaker` or `slides`), `brand`, `source` (the recording, e.g. `source/webinar.mp4`) and the requester's **Guidance** (how many clips, what to look for).
- `source/<file>`: the recording. Never modify it.

Everything is built with HyperFrames (pinned 0.8.92, update switches off): its transcriber, media-use's cut / reframe operations and a HyperFrames caption render. Use this runner's script for every step (`RUNNER` is the folder holding this CLAUDE.md; use its absolute path). Read its header comment for the details; don't run it to "see its help". Each step prints one JSON line.

1. Set `stage: "transcribing"`, activity "Transcribing the recording". Run
   `node "RUNNER/scripts/shorts.mjs" transcribe --job "JOB_DIR"`
   It writes `transcript.json` (word timings) and `transcript.txt` (one timestamped line per sentence, e.g. `[12:04.3 = 724.3s] …`). A one-hour webinar takes a few minutes.
2. Set `stage: "selecting"`, activity "Picking the best moments". Read `transcript.txt` in full and choose the moments, following the Guidance (default: the best 5–10). A good short:
   - stands on its own: no "as I said", no dangling "this" or "that slide" without context; it starts at the start of a sentence and ends on a complete thought;
   - opens with a hook in the first 3 seconds (a surprising number, a strong claim, a question) and lands a payoff;
   - runs 20–60 seconds (never under 10 or over 90), with a little air: start ~0.2 s before the first word and end ~0.4 s after the last;
   - doesn't overlap another chosen moment.
   Write `JOB_DIR/moments.json` (atomically):
   ```json
   { "fixes": {},
     "moments": [ { "id": "m1", "title": "Plain-English title, e.g. 63% of sites run outdated plugins", "start": 21.5, "end": 71.9, "hook": "One sentence on why this works as a short" } ] }
   ```
   Ids are `m1`, `m2`, … in time order. Times are seconds in the recording, taken from the transcript. `fixes` maps words the transcriber misheard to their spelling in the captions (e.g. a product or person's name); the brand's common fixes (e.g. "Acmee" → "Acme") are applied already.
3. **Speaker framing only** (`framing: speaker`): each short is a 9:16 window cut from the frame. For every moment, run `… peek --job "JOB_DIR" --at <a time inside the moment> --moment <id>` and look at the image: the yellow box is the window, the white lines mark every 10% across (thicker at 50%).
   - **First decide whether a crop can work at all.** If the person is a small region (their head-and-shoulders take up less than about 40% of the frame's height, e.g. a webcam box on a screen share), or the recording is mostly slides / screen share at that moment, a crop would blow a thumbnail up into a soft, blurry full-screen video. **Never do that.** Set `"framing": "slides"` on that moment instead: it keeps the whole frame over a blurred copy, exactly like a slides request. Say so in plain words in `activity`, e.g. "The speaker is only a small webcam box in this recording, so I kept the whole frame instead of cropping", and mention it in that moment's `hook`.
   - Otherwise set `crop_x` (0–1, where the centre of the window sits across the frame, default 0.5) so the speaker's face is inside the box with some room, and peek again to check. `crop_y` and `zoom` (1–1.5) are for small adjustments only; when in doubt keep `zoom: 1`.
4. Set `waiting: "clip_approval"`, `review: { "moments": "<JOB_DIR>/moments.json" }`, activity "N moments are ready for approval", and end your turn.
5. On `CHANGES` at clip approval: revise `moments.json` as asked and wait again (step 4).
   On `APPROVAL`: the message lists moment ids to drop (`Drop: m2, m5.` or `Drop: none.`). Remove those from `moments.json` (keep the remaining ids as they are), then set `stage: "cutting"`.
6. Cut the shorts one at a time with `… cut --job "JOB_DIR" --moment <id>`, updating `activity` as you go ("Cut 3 of 6 shorts"; keep any fallback note from step 3 in the line). Each takes about 1–2 minutes for a 30–60 second short. The script frames the clip (`speaker`: the 9:16 crop; `slides`, or a moment marked `"framing": "slides"`: the whole 16:9 frame in the upper middle over a blurred copy, so no slide text is cut off), burns word-timed captions into the lower third in the brand style (the script reads `JOB_DIR/brand/captions.json` and the brand's font itself), and writes `shorts/<id>-<title>.mp4`. Scratch goes in `work/`, which the app deletes after approval. If it exits 2 it lists `problems` (wrong size, length or missing sound): fix the moment and cut it again.
7. Run `… contact --job "JOB_DIR" --version <N>` and **look at the contact sheet** (`shorts/contact-v<N>.jpg`, three frames per short). Check: the speaker is in frame and sharp (speaker) or the slide text is fully visible (slides); the captions are readable and not covering a face; nothing is black or frozen. Fix and re-cut any short that fails.
8. Set `waiting: "final_review"`, `review: { "videos": [<absolute paths of every short, in moment order>], "duration_seconds": [<from cut>], "contact_sheet": "<path>" }`, activity "N shorts are ready for review", and end your turn.
9. On `CHANGES` at final review: the message may name specific shorts (`- m2-…: start later`) and/or give a general note. Adjust only those moments in `moments.json` (or all of them for a general note), bump `version`, re-cut only the shorts that changed (they keep their file names), make a new contact sheet with the new version number, and report every short again as in step 8. The app keeps each version's copies, so overwriting a short's file is fine.
10. On `APPROVAL` at final review: set `stage: "done"`, `waiting: null`, and end your turn. The app handles cleanup.

## Narrated slides (`KIND: narrated-slides`)

The requester uploaded a slide deck and wrote a narration for each slide. The app has already turned the deck into images. `JOB_DIR` holds:
- `BRIEF.md` (`workflow: narrated-slides`): `voice_id`, `voice_model` (normally `eleven_v4`), `aspect` (1920x1080, 1080x1920 or 1080x1350), `captions: yes|no`, `music: yes|no`, `brand`.
- `brand/`: the request's saved brand. The script takes the caption style and font from `brand/captions.json` and `brand/fonts/` itself.
- `slides/01.png`, `slides/02.png`, …: one image per slide, 1920 px wide.
- `talk-track.json`: `{ "slides": [{ "slide": 1, "image": "slides/01.png", "text": "…" }, …] }`. An empty `text` means the slide stays on screen for 3 seconds with music only.

**There is no plan stop.** The slides and the talk track are the plan: go straight to the final review. Don't rewrite, shorten or "improve" the narration; it is read exactly as written. Don't redesign the slides.

Build it with this runner's script (`RUNNER` is the folder holding this CLAUDE.md; use its absolute path). It covers the HyperFrames composition (`hyperframes-core`), the voice and sound (`media-use`'s ElevenLabs engine, called directly so the brief's model and word timestamps are kept), and the push-ins (`hyperframes-animation`). It runs every HyperFrames command pinned to 0.8.92 with the update switches off. Read its header comment for details; don't run it to "see its help". HyperFrames' own `slideshow` skill is **not** used: it makes an interactive deck, not a linear MP4. Each step prints one JSON line.

1. Set `stage: "voiceover"`, activity "Recording the narration". Run
   `node "RUNNER/scripts/narrated-slides.mjs" narrate --job "JOB_DIR"`
   It makes one narration per slide in the brief's voice and model, with word timestamps, in `audio/NN.wav` + `audio/NN.json`. It sends the brief's `voice_settings` and `voice_direction` with every request (the tag is never spoken or captioned) and records them in each `audio/NN.json`. Slides whose text, voice, model and delivery haven't changed keep their audio.
2. If the brief says `music: yes`: set activity "Adding music", then run `… sound --job "JOB_DIR"` (add `--music-prompt "<prompt>"` only if the requester's notes ask for a particular mood). It makes the house music bed (ElevenLabs Music) and one soft whoosh for the slide changes, once; later versions reuse them. If it reports `warnings` (for example the music service refused), carry on without that sound and say so in one plain sentence in `activity`. Never fail the job over music.
3. Set `stage: "building"`, activity "Putting the slides together". Run `… compose --job "JOB_DIR"`. It writes the HyperFrames project in `work/composition/` and `timing.json`. Each slide is on screen for exactly 0.3 s + its narration + 0.7 s (3 s if empty; the last slide holds 0.5 s longer), with a gentle push-in, 0.5 s crossfades centred on each change, captions if asked for, and music ducked under the voice.
4. Set `stage: "rendering"`, activity "Rendering version N". Run `… render --job "JOB_DIR" --version <N>`. It runs `hyperframes check`, renders `renders/video-v<N>.mp4` (it refuses to overwrite an existing version), writes `renders/contact-v<N>.jpg` and measures each slide's time on screen from the video itself (`renders/verify-v<N>.json`). It exits 2 and lists `problems` if the size, length, sound or slide timing is off. If so, fix the cause (usually a slide image or a narration file) and run compose and render again with the same version number after deleting the bad render.
5. **Look at the contact sheet** (open the image). Every slide must appear, in order, sharp and uncropped; captions, if on, must be readable. Then set `waiting: "final_review"`, `review: { "video": "<JOB_DIR>/renders/video-v<N>.mp4", "duration_seconds": <from render> }`, activity "Version N is ready for review", and end your turn.
6. On `CHANGES` at final review: the message lists slides with their new narration (`- Slide 2, new narration: "…"`) and/or a general note.
   - Write each new text into that slide's `text` in `talk-track.json` (atomically). Change nothing else.
   - Bump `version`, then run narrate (it re-voices only the changed slides; confirm its `generated` list is exactly those slides), compose and render with the new version number. Earlier renders stay untouched.
   - A general note that isn't about narration (e.g. "turn captions off", "no music") can't change the brief file; do what it asks only if it maps onto the steps above (e.g. skip the sound step and delete `audio/music.mp3` and `audio/whoosh.mp3` for "no music"; for captions, set a question asking the requester to make a new request with captions switched). Otherwise do your best and explain in `activity`.
   - Report again exactly as in step 5.
7. On `APPROVAL` at final review: set `stage: "done"`, `waiting: null`, and end your turn. The app handles cleanup (it deletes `work/`).

## Brands (`KIND: brand`)

The team keeps saved brands in the app; every video copies one into its `JOB_DIR/brand/`. This job makes a new brand, or edits one, and shows **sample stills** for approval. When they're approved the app saves your `brand/` folder as the brand's next version. **Stills only: no voiceover, music, sound effects or video render. Never call ElevenLabs.**

`JOB_DIR` holds:
- `BRIEF.md` (`workflow: brand`): `brand` (the id), `brand_name`, `mode: new | edit`, `base_version` (edits), `capture` (a website or `none`), and the Sources and (edits) Changes requested sections.
- `brand/`: your output folder. For an edit it already holds the current version (`frame.md`, `captions.json`, `logos/`, `fonts/`); change only what's asked. For "start from a finished video" it holds that video's `frame.md`. Otherwise it's empty.
- `sources/`: uploaded logos, reference images and fonts (may be empty). `art_direction.md`: written direction, when given.

1. Set `stage: "capture"` (or `"planning"` with no website), activity "Looking at the website" / "Reading the brief".
2. **Website** (`capture:` is a URL): run HyperFrames capture (pinned, switches on, as in `/product-launch-video` Step 1) into `JOB_DIR/capture`: `… npx hyperframes@0.8.92 capture "<URL>" -o ./capture --json`. Take the brand's real colours, type families and logo from it (`capture/extracted/tokens.json`, `capture/assets/`, the screenshots). A `capture/BLOCKED.md` is a hard stop for the website only: say so in `activity` and carry on with the other sources, or set `waiting: "question"` if nothing else is left.
3. **Write `brand/frame.md`** with `/product-launch-video` Step 2 (design system): put the brand's colours and fonts into `capture/extracted/tokens.json` (create it when there was no capture), pick the preset closest to the look, run `build-frame.mjs`, then edit the result by hand until it states the brand exactly and **never contradicts itself**: one canvas colour, one primary accent with its exact hex everywhere (the description, the colour table and every component must agree), the real type families, logo rules, and any "never do" rules from the direction. Rename it (the `name:` line) to the brand's name. Move the finished file to `brand/frame.md`. For an edit, start from the existing `brand/frame.md` instead and apply only the requested changes.
4. **Logos and fonts:** copy the logo files the brand should use into `brand/logos/` (from `sources/` or the capture, SVG or PNG with a transparent background preferred; never draw or invent a logo). Copy font files the brand should use into `brand/fonts/` (from `sources/` or the capture; WOFF2/WOFF/TTF/OTF). Keep both small (no video, nothing over 25 MB).
5. **Captions style** (`brand/captions.json`), always: `{ "font": "<a file in brand/fonts/, or Inter-800.woff2>", "text": "#FFFFFF", "highlight": "#RRGGBB", "fixes": { "Misheard": "Brand" } }`. `font` is a heavy weight that reads at phone size; `highlight` is the box colour behind the current word (white text sits on it, so it needs contrast); `fixes` maps likely transcription mistakes of the brand's name to its spelling. Exact six-digit hex colours only.
6. **`brand/NOTES.md`:** a few plain lines on where the look came from ("Colours and logo from example.com; type from the uploaded font; cream canvas per the art direction").
7. **Samples:** set `stage: "rendering"`, activity "Making the sample frames". Build a tiny HyperFrames project in `JOB_DIR/work/samples-v<N>/` (1920×1080) with four scenes that use `brand/frame.md` and the brand's logo and fonts: **cover** (title card with the logo and a headline), **data** (a stat or chart screen), **quote** (a customer quote), **cta** (closing call to action). Use short, plausible placeholder copy about the brand. Run `… npx hyperframes@0.8.92 check` on it, then capture one still per scene with `… npx hyperframes@0.8.92 snapshot --at <t1>,<t2>,<t3>,<t4>` (a moment where each scene is fully on screen). Save them as `JOB_DIR/samples/v<N>/01-cover.png`, `02-data.png`, `03-quote.png`, `04-cta.png` (`N` = status.json `version`). **Look at every still** and fix anything off-brand, cramped or unreadable before reporting.
8. Set `waiting: "final_review"`, `review: { "samples": [<absolute paths of the four stills, in order>], "brand": "<JOB_DIR>/brand" }`, activity "Sample frames (round N) are ready for approval", and end your turn.
9. On `CHANGES`: revise `brand/` as asked, bump `version`, render new stills into `samples/v<N>/` (never overwrite an earlier round) and report again as in step 8.
10. On `APPROVAL`: the app has already saved `brand/` as the new version. Set `stage: "done"`, `waiting: null`, and end your turn.

## Writing for the team

Every `activity` line and `question` is read by marketers, not engineers. Plain words, no file paths, no jargon. Good: "Captured 6 screens from the pricing page". Bad: "capture.mjs exited 0".
