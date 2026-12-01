# Haja: design spec

Layout is the product. Every rule below is either checked by `tests/layout.e2e.mjs` (marked **[checked]**) or is a
decision written down so nobody has to re-decide it. If you change a rule, change the check in the same PR.

## 1. Principles

1. **One screen at a time on a phone.** Welcome, chat list and conversation never share the viewport. **[checked]**
2. **Thumb first.** Primary actions live in the bottom half on mobile; every tap target is at least 44 × 44 px. **[checked]**
3. **Say the promise where it matters.** "No phone, no email" on the welcome screen; "end-to-end encrypted · gone from the
   server in 7 days" under every conversation title. Never a wall of fine print.
4. **Agents are visible.** A message written by an agent always carries a pill naming the agent. It is never styled like
   a normal message from the person.
5. **Quiet chrome, loud content.** Neutral surfaces, one accent colour (the "light", amber), no gradients behind text.

## 2. Tokens

| token | dark (default) | light | use |
|---|---|---|---|
| `--bg` | `#0d0c0a` | `#f7f4ee` | page |
| `--surface` | `#161411` | `#ffffff` | panels, list |
| `--raised` | `#211e1a` | `#efe9df` | inputs, their bubbles |
| `--line` | `#2c2823` | `#e3dccf` | hairlines |
| `--ink` | `#f5f0e6` | `#1a1712` | text |
| `--muted` | `#a69e91` | `#6b6457` | secondary text (≥ 4.5:1 on `--bg` and `--surface`) |
| `--accent` | `#f5b73b` | `#f5b73b` | primary button, my bubbles, focus ring |
| `--on-accent` | `#1b1405` | `#1b1405` | text on accent |
| `--agent` | `#8fb8ff` | `#2e5aac` | agent pill |

- **Contrast:** body text ≥ 4.5:1 and large text (≥ 24 px) ≥ 3:1 against its own background. **[checked]**
- **Type:** system stack (`-apple-system, "SF Pro Text", "Segoe UI", Roboto, sans-serif`). Scale 13 / 15 / 17 / 22 / 34 px.
  Inputs are 17 px so iOS Safari never zooms on focus (anything < 16 px zooms). **[checked]**
- **Radius:** 12 (controls), 20 (bubbles, sheets), 999 (pills, avatars). **Spacing:** 4-px grid; side gutter 16 px on phones.
- **Motion:** 160 ms ease-out for sheets and new messages; nothing moves when `prefers-reduced-motion` is set.

## 3. Screens

### Welcome (no key on this device): premium, cinematic
- Follows `.claude/skills/premium` (monorepo): one big real image, serif title (Bodoni Moda, self-hosted), small
  uppercase eyebrow with .3em tracking, one italic accent word, outline button that fills on hover, 7 % film grain.
- The image is a real Unsplash editorial portrait (a model on a vintage telephone, against a marble wall) moved in 3D by **Lente** (our camera engine: depth from the photo, a virtual
  camera through it), rendered frame by frame into a 16 s ping-pong loop at the photo's own 2:3 (720 × 1080): `media/heroi.mp4` (H.264, no audio, < 1.5 MB)
  and `media/heroi-poster.jpg` (< 100 KB). Credits in `media/creditos.json` and on the page.
- Always dark, whatever the system theme. Phone: the whole frame first, uncropped at its own 2:3 (her, the desk phone, the table),
  then the words below on the dark, and the page scrolls; nothing covers her, the desk phone or the table. Desktop: the film on the left at its own 2:3, the words on the right.
- `prefers-reduced-motion` or data saver: no video, the poster stays. The server answers byte ranges (206): without
  them iPhone Safari never plays the MP4. **[checked]** by `relay.test.mjs`.

#### Previous welcome (kept for the record)
- Logo mark (a ray of light) + wordmark, then headline **"Talk without giving away your number."** and one sub line.
- Three proof points with icons: *No phone, no email* · *End-to-end encrypted* · *Gone from the server in 7 days*.
- Name field + primary button **Create my Haja** (full width, 52 px), pinned to the lower half on phones.
- Secondary: "I already have a key" opens a sheet with the key field.
- Footer: "Open source · AGPL-3.0" linking to the repo.

### Chats (list)
- Top bar: title **Chats**, buttons **My link** (QR + share) and **New chat**.
- Row: 48 px avatar (initials on a colour derived from the public key), name, last message (one line, ellipsis),
  relative time. Rows are 72 px tall. Unknown names show a short key (`npub1abcd…wxyz`), never a raw hex.
- Empty state: centred illustration-free text **"No chats yet"** + primary **Share my link** + secondary **Paste a link**.

### Conversation
- Header: back (phone only), avatar, name, and the subtitle *Encrypted · gone from the server in 7 days* (short enough for a 375 px phone).
- Bubbles: mine on the right in `--accent`/`--on-accent`, theirs on the left in `--raised`. Max width 78 % (560 px cap on desktop: long lines are hard to read).
  Time inside the bubble, 12 px, `--muted`-equivalent on that bubble. Consecutive messages from the same side group
  (smaller gap, only the last shows the tail radius). Day separators ("Today", "Yesterday", date).
- Agent message: pill above the text **"via <agent> · agent"** in `--agent`.
- Composer: auto-growing textarea (1 to 6 lines), round send button 44 px, Enter sends, Shift+Enter adds a line.
  Sticky to the bottom with `env(safe-area-inset-bottom)`.

### My link (sheet)
- QR code of `https://haja.chat/#to=<npub>` (for adding someone in person), the link, **Copy**, **Share**
  (native share sheet where available, else WhatsApp), and "Back up my key" behind a disclosure with a warning.

### New chat (sheet)
- One field "Paste a Haja link or npub", **Start chat**. Errors inline under the field, never in a toast only.

## 4. Responsive

- **< 760 px:** one screen at a time: list → conversation (back returns). Sheets come from the bottom.
- **≥ 760 px:** two panes: list 360 px + conversation. No conversation selected → right pane shows the logo and
  "Pick a chat or share your link". Sheets are centred dialogs, 440 px wide.
- Never horizontal scroll at any width from 320 px up. **[checked]**
- `viewport-fit=cover` and safe-area insets on top bar and composer (iPhone notch and home bar).

## 5. Installable

- `manifest.json` (name, icons, `display: standalone`, theme colours) and an `apple-touch-icon`, so "Add to Home
  Screen" gives an app with its own icon and no browser bar.

## 6. What the layout check fails on

`tests/layout.e2e.mjs` renders welcome, chat list, empty state, conversation (with an agent message) and the My link sheet
at 375 × 812 (iPhone), 390 × 844 and 1280 × 800, in dark and light, and fails if:

- more than one of welcome / list / conversation is visible on a phone;
- any visible text is below its contrast floor;
- any visible button, link or input is smaller than 44 × 44 px;
- the page scrolls horizontally;
- any input renders under 16 px (iOS zoom);
- an agent message has no agent pill.

It also writes the screenshots to a folder when given one, so a person can look at them in the PR.
