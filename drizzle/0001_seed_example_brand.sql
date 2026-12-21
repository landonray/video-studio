-- The starter brand: "Example", official version 1, the same look as runner/brands/example
-- (frame.md and captions.json). Make your own on the Brands page; change DEFAULT_BRAND in
-- shared/constants.ts if you want new videos to start on yours.
INSERT INTO "brands" ("slug", "name", "official") VALUES ('example', 'Example', true)
ON CONFLICT ("slug") DO NOTHING;--> statement-breakpoint
INSERT INTO "brand_versions" ("brand_id", "version", "frame_md", "captions", "source_notes")
SELECT "id", 1, $frame$---
version: 1
name: Example — Frame (video / frame layer)
description: >
  A neutral starter look for Video Studio. One frame is 1920×1080 (9:16 and 4:5 are the same atoms
  recomposed). White canvas, one blue accent, a three-step gray text ladder, Inter throughout, soft
  tinted cards with no shadows. Replace it with your own brand from the Brands page.
unit: the frame — 1920×1080 primary; 9:16 and 4:5 recompose the same atoms
principle: atoms are fixed · composition is free · numbers come from the script

colors:
  bg: "#FFFFFF"
  primary: "#2F6BFF"
  text: "#1F2430"
  text-muted: "#5A6172"
  text-light: "#9AA1AF"
  accent-light: "rgba(47, 107, 255, 0.08)"
  border: "rgba(47, 107, 255, 0.22)"
  card-bg: "rgba(47, 107, 255, 0.04)"
  positive: "#0E9F6E"
  negative: "#D93636"

radii:
  pill: "100px"
  card: "14px"
  bar: "6px"

typography:
  body:     { fontFamily: "Inter", cqw: 0.9, weight: 400, lineHeight: 1.55, color: "text-muted" }
  eyebrow:  { fontFamily: "Inter", cqw: 0.8, weight: 600, tracking: "0.08em", upper: true, color: "primary" }
  h2:       { fontFamily: "Inter", cqw: 2.6, weight: 700, lineHeight: 1.1, tracking: "-0.02em", color: "text" }
  h1:       { fontFamily: "Inter", cqw: 4.2, weight: 800, lineHeight: 1.05, tracking: "-0.02em", color: "text" }
  stat-num: { fontFamily: "Inter", cqw: 3.0, weight: 800, lineHeight: 1.0, color: "primary" }

spacing:
  pad-x: "5cqw"
  pad-y: "5cqw"
  gap: "1.4cqw"

components:
  card:
    backgroundColor: "{colors.card-bg}"
    border: "1.5px solid {colors.border}"
    rounded: "{radii.card}"
    shadow: "none"
  pill:
    backgroundColor: "{colors.accent-light}"
    textColor: "{colors.primary}"
    rounded: "{radii.pill}"
  cta-button:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.bg}"
    rounded: "{radii.pill}"
    description: "The one solid element in the system."
  progress-bar:
    backgroundColor: "{colors.accent-light}"
    fill: "{colors.primary}"
    rounded: "{radii.bar}"
    description: "A thin bar along the bottom edge on every content frame."
---

# Example — frame layer

A plain, readable house style to start from. It has no logo: use an uploaded logo when the request
includes one, and never invent a logo or a product screen.

## Rules

- **One accent.** Blue (`primary`) marks the single most important thing in a frame: a number, a
  word, a button. Everything else is the text ladder on white.
- **Type.** Inter only. Headlines are heavy and tight; body copy is regular and muted.
- **Cards.** 4% blue fill, 22% blue border, 14px radius, no shadow, never a solid colour.
- **Numbers come from the script.** Never make up a figure, a customer, a quote or a logo.
- **Motion.** Calm: fades and short slides (200–400 ms), nothing bouncy.

## Frames

### 1 · Cover
White ground. Eyebrow, then a two-line `h1` on the left; a short `body` subtitle under it. A soft
`accent-light` shape may fill the right third. No other chrome.

### 2 · Point
Eyebrow + `h2` at the top, then one idea: a sentence, a screenshot in a card, or up to three cards
in a row. Progress bar along the bottom.

### 3 · Number
One `stat-num` with a one-line label beneath it, centred, lots of white space around it.

### 4 · Steps
Two to four numbered steps in a row or a column, each a card with a short label.

### 5 · Call to action
`h2` with the ask, one `cta-button`, and the address or next step in `body` text.
$frame$, $caps${"font": "Inter-800.woff2", "text": "#FFFFFF", "highlight": "#2F6BFF", "fixes": {}}$caps$::jsonb, 'The starter brand that ships with Video Studio (runner/brands/example).'
FROM "brands" WHERE "slug" = 'example'
ON CONFLICT DO NOTHING;
