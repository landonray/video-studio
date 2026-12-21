# Video Studio: how it works

Video Studio makes videos for your team. You fill in a form, approve the plan, review the result and download it. A video-making assistant does the work in the background.

## Signing in

Open your team's Video Studio address. Cloudflare Access asks you to sign in with your **work email** before the app opens. That's the only sign-in. If Cloudflare won't let you in, your email isn't on the list yet: ask whoever runs Video Studio for your team.

## The three kinds of video

**Explainer.** A narrated, captioned video in 16:9, 9:16 or 4:5, from 15 seconds up to 15 minutes. Tell it the key message and audience, and give it a web page to capture, a script, or both. Add screenshots or a logo if you have them. Pick a voice from the list (each has a play button). The first time, nothing is picked for you: choose one and press **Make this my default voice**, and your forms (and any AI agent acting for you) will start on it from then on.

If you paste a script, choose how it's used:
- **Read it word for word**: every word is spoken exactly as written. The script sets the length, so there's no length to pick: the form shows what it works out to (800 words is about 5:20).
- **Tighten it up**: the studio rewrites it to fit the length you pick (15 seconds to 5 minutes).
- **It's a full production script**: scenes with the spoken lines marked `VO:` (or `Voiceover:` / `Narrator:`), plus on-screen notes, look and motion, sound and rules. Only the `VO:` lines are spoken, word for word; everything else is followed as direction and never read out. The form shows how many words and scenes it found and the length. If it can't find any `VO:` lines it tells you how to mark them.

**Art direction** (optional) is a box for the look and feel: colours, fonts, motion, sound, rules to follow. Use it when your script is narration only. For a video that shouldn't use any saved brand (a client's product, say), pick the brand **Use my art direction**: the video then uses no saved brand and takes its whole look from your art direction or your production script. On the plan, check the "How I read the direction" note at the top of the storyboard: it's your chance to catch a misreading before anything is built.

**Webinar → shorts.** Upload one long recording (a webinar, demo or talk, up to 10 GB). You get a batch of vertical, captioned clips for Reels, Shorts and TikTok. Choose what's in the recording:
- **Speaker / camera**: the video is cropped to vertical around the speaker.
- **Slides / screen share**: the whole slide is kept, sitting over a blurred copy of itself, with captions underneath. Use this whenever the recording is mostly slides. Cropping cuts slide text off at the sides.

Add guidance if you like ("focus on the pricing Q&A", "best 5"). Keep the page open until the upload says it's done. If the connection drops it retries on its own; if you reload the page, pick the same file again and it carries on where it stopped.

**Narrated slides.** Upload a **PDF** of your deck (a PowerPoint works too; export Keynote or Google Slides to PDF first). Every slide appears with a box under it: type what should be said on that slide, or paste the whole script with lines like `Slide 3:` and it fills the boxes for you. A PowerPoint's speaker notes fill the boxes automatically. A slide left empty stays up for 3 seconds with music only. Choose **Keep my slides exactly** (your slides, gentle motion, each slide on screen exactly as long as its narration) or **Redesign in motion** (your deck becomes an explainer).

## What happens next, and how long it takes

By default one video is made at a time. If someone else's is being made, yours shows **Queued** with its place in line and starts by itself.

| Kind | Steps | Roughly how long |
|---|---|---|
| Explainer (15 s) | Plan → you approve → video → you review | Plan in about 2 minutes. First version about 10 minutes after you approve. A change about 5 minutes. Longer videos take longer, roughly in proportion to their length. |
| Shorts | Clip list → you approve → shorts → you review | 6-minute recording: clip list in about 1 minute, shorts a few minutes later. One-hour recording: about 20 minutes to the clip list, then about 20 minutes to cut the shorts. |
| Narrated slides (4 slides) | Straight to the video → you review | About 2 minutes to the first version. A change to one slide about 1 minute. |

These are rough figures from test runs on one machine; yours depend on your hardware. If your team has set up Slack, its channel gets a post when something needs you.

## Approving and requesting changes

You can leave the page; the request keeps going. When it needs someone it moves to the top of the Videos list as **Waiting for approval** or **Ready for review**. **Anyone on the team can approve anyone's video.**

- **Plan (explainers):** read the script and storyboard, then **Approve plan** or **Request changes**.
- **Clip list (shorts):** each proposed clip shows its title, times and what's said. Untick any you don't want, then **Approve** (the button counts the clips you're keeping). Or request changes.
- **Review:** watch it, then **Approve** or **Request changes**. Every change makes a new version (v2, v3…) and the earlier ones stay on the page.

**Ask for changes well.** Be specific and point at the exact spot:
- Explainers: name the moment. "At 0:12, the pricing card is too small to read on a phone." "Swap 'effortless' for 'simple' in the last line."
- Shorts: use the **Redo this one** box under that short. "Start two seconds later, after the 'um'."
- Narrated slides: edit the narration in that slide's box. Only the slides you change are re-recorded.

One clear list of changes beats several small rounds.

## Finished videos

Download from the request page (shorts can be downloaded one by one or all as a zip). Approved videos also live in the **Gallery**, searchable by title and by who asked.

**Changing an approved video.** Open it and press **Request changes**: the same form as at review (a note, notes per short, or new narration per slide). It makes a new version; the approved one stays approved and downloadable until you approve the new one, and **Cancel the edit** keeps it as it is. The Gallery always shows the latest approved version. Videos whose working files were cleared from the server can't be edited (you'll be told); make a new request instead.

## Brands

Every form has a **Brand** dropdown. A brand is a saved look (colours, type, logo, caption style), and every video keeps the exact version of the brand it was asked for with, even if the brand changes while it's being made. The **Brands** page lists them all with sample frames.

- **Anyone can make a brand.** Click **New brand**, give it a name and something to work from: a website (the studio picks up its colours, type and logo), written art direction, uploaded logos or fonts, or a finished video whose look you liked. The studio shows four sample frames (a title card, a data screen, a quote and a closing call to action). Approve them and the brand is ready for everyone; or ask for changes and you get a new round. Nothing is saved until you approve.
- **Editing** works the same way: describe what should change, approve the new samples, and new videos use the new version.
- **Official brands** (like the starter **Example** brand) have a badge, and only an owner can change or retire them. You can edit or retire brands you made yourself.
- **Shorts** list only brands with a caption style. Every brand made in the app has one.
- Retired brands leave the dropdowns; videos that used them still show their name.
- **AI agents can do this too.** If you use Video Studio from Claude (the connector), it can make or change a brand for you with the same rules. It shows you the four sample frames in the chat and should ask for your OK before approving them.

## Connect your own agent

You can ask your own Claude to make, check and approve videos for you, no forms needed. Connect it once:

- **claude.ai or Claude Desktop:** go to **Settings → Connectors → Add custom connector**. Name it `Video Studio` and use the URL `https://<your Video Studio address>/mcp`. Click **Connect** and sign in with your work email, the same as for the app. You stay connected for about two weeks at a time.
- **Claude Code:** run `claude mcp add --transport http video-studio https://<your Video Studio address>/mcp`, then type `/mcp` in Claude Code and choose to sign in.

Then just ask, for example: *"Using Video Studio, make a 60-second explainer from this script"*, *"list my videos"*, or *"approve the plan for my latest video"*. Your Claude acts as you, with the same rules as the app: it uses your default voice (it will ask you to pick one if you haven't), shows you plans and samples, and the request page says "via MCP connector".

## Comments

The comment box on each request is for the team. The video assistant doesn't read it: to change the video, use **Request changes**.

## "Needs attention"

Something went wrong behind the scenes (for example, the job stopped part way). The page says what happened, and Slack gets a post if it's set up. You don't need to do anything. An owner looks at it and presses **Retry**, which picks up where it left off. **Cancel** stops a request at any point; anyone can cancel.
