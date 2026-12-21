# Video Studio's MCP server

Other systems and AI agents (Claude Code, claude.ai, Claude Desktop, automations) can ask for
videos, approve them and download them **without the web pages**. They connect to
`https://<your Video Studio host>/mcp` (for example `https://video.example.com/mcp`).

The server sits behind the same Cloudflare Access sign-in as the rest of the app. It
recognises two kinds of sign-in:

| Who | How they sign in | Who the videos belong to |
|---|---|---|
| **A person** using claude.ai, Claude Desktop or Claude Code | A **connector**. They sign in once through Cloudflare, as they do for the app (Part 2). No setup per person. | That person. The request page says "via MCP connector". |
| An unattended automation (a scheduled script, Zapier) with nobody there to sign in | A Cloudflare Access **service token**: two headers, set up once per automation (Part 1) | The teammate the token is tied to. The request page says "via <token name>". |

Most people only need Part 2b. Part 1 is only for automations.

The usual rules apply either way:
- Owners' requests (`OWNER_EMAILS`) start private. Everyone else's are shared.
- A teammate can never see a private request. To them it looks exactly like one that doesn't exist.
- Slack posts, alerts and the activity feed work as they do for requests made in the app.
- Agents may act entirely on their own: approve the plan, ask for changes, answer the studio's
  questions and approve the final video. Anyone can still step in from the request page at any time.

---

## Part 1: a service token for a script or agent

Do this once for each teammate (or each automation) that should use the MCP server.

### 1a. Create the token in Cloudflare

1. Go to https://one.dash.cloudflare.com and pick the account that protects your Video Studio hostname.
2. In the left menu, open **Access controls → Service credentials → Service Tokens**.
3. Click **Create Service Token**.
4. **Name:** say whose it is and what it's for, e.g. `Video Studio – Alex's Claude Code`.
5. **Service Token Duration:** pick **Non-expiring**, or a year if you'd rather rotate it.
6. Click **Generate token**. Cloudflare shows a **Client ID** (it ends in `.access`) and a
   **Client Secret**. **Copy both now: the secret is shown only once.** Keep them somewhere private,
   such as your password manager.

### 1b. Let service tokens through the Video Studio application (first token only)

1. Still in Zero Trust, open **Access controls → Applications** and edit the Video Studio
   application (the one for your Video Studio hostname).
2. Open its **Policies** tab and click **Add a policy** (or **Create new policy**).
3. **Policy name:** `Video Studio service tokens`.
4. **Action:** **Service Auth**. This matters: with "Allow", Cloudflare would send the token to a
   login page.
5. Under **Add rules → Include**, choose **Service Token** and pick the token from 1a. For later
   tokens, come back and add each one to this rule. (Choosing **Any Access Service Token** also works,
   but then any token in the account gets through to the app. The app still refuses any token not
   listed in `SERVICE_TOKENS`.)
6. Save the policy, then save the application. Your existing email policy stays as it is.

### 1c. Tell Video Studio who the token belongs to

Add one line to the `.env` on the machine that runs the app. Separate entries
with `;`. Each entry is `<Client ID>|<owner's email>|<label shown as "via …">`:

```
SERVICE_TOKENS=1a2b3c4d.access|alex@example.com|Alex's Claude Code;5e6f7a8b.access|jordan@example.com|Jordan's Zapier
```

- The **email** decides whose videos the token makes. Owners' start private; anyone else's are shared.
- The **label** is what the request page and the activity feed show ("via Jordan's Zapier").
- A token that isn't listed is refused (401), even though Cloudflare let it through.
- A typo in this line stops the app from starting, with an error saying which entry is wrong. A
  mistake can't silently give a token to the wrong person.
- After changing `.env`, restart the app (with the LaunchAgent from `scripts/README.md`:
  `launchctl kickstart -k gui/$(id -u)/local.video-studio`).

### 1d. Add it to Claude Code

Run this on the machine where Claude Code runs, with the Client ID and secret from 1a:

```
claude mcp add --transport http video-studio https://video.example.com/mcp \
  --header "CF-Access-Client-Id: <Client ID>" \
  --header "CF-Access-Client-Secret: <Client Secret>"
```

Or, to share it with a project without putting the secret in the file, add this to `.mcp.json` and
set the two environment variables on each machine:

```json
{
  "mcpServers": {
    "video-studio": {
      "type": "http",
      "url": "https://video.example.com/mcp",
      "headers": {
        "CF-Access-Client-Id": "${VIDEO_STUDIO_CLIENT_ID}",
        "CF-Access-Client-Secret": "${VIDEO_STUDIO_CLIENT_SECRET}"
      }
    }
  }
}
```

Any other program uses the same two headers on every request: on `POST /mcp`, and on the
download links the tools return (finished videos, thumbnails, the shorts zip).

**Where a service token works:** only `/mcp` and the file downloads. Everything else (the web
pages, the rest of the API, uploading through the browser uploader) refuses a service token with 401.

---

## Part 2: a connector in claude.ai or Claude Desktop

claude.ai and Claude Desktop custom connectors sign in with OAuth. Cloudflare Access can do that
itself through **Managed OAuth**, so the app needs no extra sign-in code of its own.

### 2a. Turn on Managed OAuth for the Video Studio application

1. In Zero Trust, open **Access controls → Applications**. On the Video Studio application, open the
   **⋯** menu and choose **Edit**.
2. Open the **Advanced settings** tab and turn on **Managed OAuth**.
3. Fill in its settings:
   - **Allowed redirect URIs:** add `https://claude.ai/api/mcp/auth_callback` and
     `https://claude.com/api/mcp/auth_callback`.
   - **Allow localhost clients** and **Allow loopback clients:** on, so Claude Code can also sign
     in this way. Off is fine if only claude.ai and Desktop will use it.
   - **Access token lifetime:** leave the default (15 minutes).
   - **Grant session duration:** 2 weeks, so people aren't asked to sign in every day.
4. Save.

Browsers keep working as before. Cloudflare sends only non-browser clients (MCP apps) a "sign in
with OAuth" answer instead of the login page.

### 2b. Add the connector

The person adding the connector needs to be on the Video Studio application's email policy (the
same list as for the web app).

- **claude.ai:** **Settings → Connectors → Add custom connector**. Name: `Video Studio`. URL:
  `https://video.example.com/mcp`. Leave the advanced OAuth fields empty. Click **Add**, then
  **Connect**. A Cloudflare sign-in window opens; sign in as you do for the app.
- **Claude Desktop:** the same steps under **Settings → Connectors**. Desktop shares claude.ai's
  connectors when you're signed in to the same account.
- **Claude Code:** `claude mcp add --transport http video-studio https://video.example.com/mcp`,
  then `/mcp` in Claude Code to sign in (a browser window opens). This relies on "Allow localhost
  clients" in 2a.
- On a Team or Enterprise plan, an owner may have to add the connector under **Organization
  settings → Connectors** first.

### 2c. Check that it works (once, after 2a)

From any computer: `curl -i https://video.example.com/mcp`. You should see `401` and a
`WWW-Authenticate` header that names a `.well-known` address. If you see `302` (a redirect to the
login page) instead, Managed OAuth isn't on for this application.

---

## How this works, with sources

| Claim | Source |
|---|---|
| A service-token JWT has no `email`; `common_name` is the token's Client ID; `sub` is empty; `type` is `app` | Cloudflare's docs: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/ |
| Service tokens need a **Service Auth** policy and send `CF-Access-Client-Id` / `CF-Access-Client-Secret` | https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/ |
| Managed OAuth (Advanced settings tab) turns Access into the OAuth server for MCP clients, and the origin gets a normal signed `Cf-Access-Jwt-Assertion` with the person's email, so the app's own check works unchanged | https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/ |
| claude.ai, Desktop and Claude Code all use the same connector sign-in, with the claude.ai callback above | https://claude.com/docs/connectors/building/authentication |

The app never sends its own `WWW-Authenticate` header and has no OAuth code: Cloudflare does all of
it. If your setup can't use Managed OAuth, the fallback is Cloudflare's "Access for SaaS" OIDC
application with your own OAuth endpoints, which this codebase doesn't include.

---

## The tools

Every tool acts as the signed-in person (or the token's owner).

| Tool | What it does |
|---|---|
| `get_options` | Kinds, lengths, formats, the active saved brands (`brands`: id, name, official, which kinds each supports), script modes (and the production-script format), voices (each with a `preview_url` sample), your `default_voice_id` (null if you have none), shorts framings, slide looks, file rules. Call first. |
| `add_file` | Gives the studio a file: `image` (explainer), `deck` (PDF/.pptx), `webinar` (MP4/MOV up to 10 GB), `brand` (a logo, reference image or font for `create_brand` / `edit_brand`). By https link (Drive, Slides, Dropbox and S3 links work), or inline base64 up to 8 MB. Waits up to 20 s, then reports progress. |
| `get_file` | A file's progress: `downloading` → (`reading_deck`) → `ready`, or `failed` with the reason. A ready deck lists its slides and speaker notes. |
| `create_explainer` | Every form option: message, audience, length, format, brand (a brand id from `get_options`, or `custom`), voice, page to capture, script with mode (`word_for_word`, `tighten`, `production`), art direction, skip storyboard, images. |
| `create_narrated_slides` | A ready deck plus one narration per slide, look (`exact`/`redesign`), format, voice, captions, music, brand id. |
| `create_shorts` | A ready recording, guidance, framing (`speaker`/`slides`), brand id (only brands whose `kinds` include `shorts`, i.e. that have a captions style). |
| `list_videos` | Mine or all (that you can see), optionally only those waiting on a person. |
| `get_video` | Status, stage, what to do next, the plan (script and storyboard) or clip list, any question, every version with download links, the request page link, `can_request_changes` (approved and editable) and `edit_in_progress` (an edit of the approved video under way). |
| `approve_plan` | Approves the plan (or a shorts clip list, optionally dropping clips). |
| `request_plan_changes` | Sends the plan or clip list back with changes. |
| `answer_question` | Answers the studio's question. |
| `approve_video` | Approves the version under review. Can be reopened later with `request_video_changes`, which makes a new version. |
| `request_video_changes` | Changes to the version under review, or to an approved video (it queues an edit that makes the next version; the approved one stays approved until that's approved): notes, per-clip notes (shorts), or new narration for specific slides (narrated slides). |
| `cancel_video` | Cancels the request. During an edit of an approved video it cancels only the edit, back to the approved version. |
| `retry_video` | Restarts a stuck job. |
| `set_video_privacy` | Owners only: makes one of an owner's requests private or shared. |
| `set_default_voice` | Saves your default narration voice (a `voice_id` from `get_options`), or clears it with `null`. The web forms preselect it too. |
| `list_brands` | Every saved brand (retired too): id, name, official, kinds, live version, any open brand job and what it waits for, whether you may change it. Also `source_videos`: finished videos you can see whose look a new brand can start from. |
| `get_brand` | One brand: live version, caption style, version history, its `frame_md`, the open brand job (status, question, round, sample stills) and what to do next. The sample stills come back **as images** (768 px JPEGs; the open round's, else the live version's) plus download links. `include_images: false` for JSON only. |
| `create_brand` | A new brand from any mix of `website_url`, `art_direction`, `file_ids` (from `add_file` kind `brand`) and `source_video_id`. Queues a brand job that makes four sample stills. |
| `edit_brand` | Changes a brand (`changes`, optional `website_url` / `file_ids`) from its live version. Queues a brand job. |
| `approve_brand_samples` | Approves the stills under review: they become the brand's next version, live for every new video. |
| `request_brand_changes` | Sends the stills back with changes; a new round, nothing goes live. |
| `answer_brand_question` | Answers a brand job's question. |
| `retry_brand_job` | Restarts a stuck brand job. |
| `cancel_brand_job` | Stops the brand's open job. |
| `set_brand_official` | Owners only: marks a brand official or not. |
| `set_brand_privacy` | Owners only: makes a brand private (only owners can see or use it) or shared. A brand a teammate made always stays shared. |
| `retire_brand` | Retires a brand (or brings it back with `retired: false`). |

### Voices

Each person has their own default narration voice. `create_explainer` and `create_narrated_slides` use `voice_id` if you pass one, otherwise your default. Anyone on `OWNER_EMAILS` with no saved default gets the house default voice (`DEFAULT_VOICE_ID` in `shared/constants.ts`). Anyone else with no default must choose: the call fails with "Choose a voice: you have no default voice…". An agent should then ask the person which voice they want (play or share the `preview_url` samples from `get_options`), pass it as `voice_id`, and offer to save it with `set_default_voice`. Any `voice_id` not in the app's ElevenLabs account is refused with a `voiceId:` error (when the voice list can't be loaded, the id is accepted rather than blocking the request).

### Brands

`brand` on every `create_*` tool is a saved brand's id (e.g. `example`), default `example` (`DEFAULT_BRAND`). The same check as the web forms applies: a retired or unknown brand, or a brand without a captions style for shorts, is refused with a `brand:` error. The request pins the brand's current version, so a later edit never changes it. Brand jobs never appear in `list_videos`, and every video tool (`get_video`, `approve_video`, `cancel_video`, …) treats a brand job's id as missing; they're steered with the brand tools below.

Making, editing and approving brands follows exactly the Brands page's rules, because the tools call the same code:
- Anyone can `create_brand`. Only owners (`OWNER_EMAILS`) change or retire an official brand, or make one official; a creator changes or retires their own unofficial brand. `list_brands` / `get_brand` say `can_edit`.
- Approving, changing, answering, retrying or cancelling a brand job needs that same right to change the brand. Others can look but get "Only the person who made this brand (or an owner)…".
- One open job per brand. A brand job is private exactly when its brand is.
- **Private brands** exist only for owners. For anyone else every brand tool answers a private brand's id exactly like an unknown one, `get_options` and `list_brands` leave it out, and `create_*` refuse it with the unknown-brand `brand:` error. Owners see `private: true` on it in `get_options`, `list_brands` and `get_brand`.
- `source_video_id` must be a finished video you can see (`list_brands` `source_videos`); an owner's private video is answered exactly like a missing one for anyone else.
- **Agents must show the person the sample stills and get their OK before `approve_brand_samples`.** In claude.ai the images from `get_brand` show inline. Approving publishes the version immediately; videos already asked for keep the version they started with.
- Download links: a round under review uses `/api/files/deliverables/<id>`; a published version's stills use `/api/brands/<id>/versions/<n>/samples/<i>`. Both work with a service token; the rest of `/api/brands…` stays people-only.

### Files, in more detail
- Links must be **https** and downloadable without signing in. Drive and Slides files must be
  shared with "Anyone with the link". A Slides link downloads as .pptx, which keeps the speaker notes.
- The download happens on the machine that runs the app, in the background, so a multi-GB webinar
  is fine. The agent checks back with `get_file`.
- The server refuses any link that points into a private network: private, loopback, link-local,
  Tailscale and cloud-metadata addresses, including after a redirect. It also refuses links that
  open a web page instead of a file, files over the usual size limits, and files whose contents
  don't match their type.
- A file can be used for one request only. Files are tracked in memory: after an app restart, a
  file that wasn't used yet has to be added again.
