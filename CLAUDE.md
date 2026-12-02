# Jyutpin: project context

Mandarin flashcard app for a native **Cantonese** speaker learning **Mandarin**. It runs on the
owner's phone (installed to the home screen) and computer, and keeps progress in sync between them.

- Live: https://jyutpin.linksta7.workers.dev/ (behind Cloudflare Access; only the owner can sign in)
- Repo: github.com/ericchowder/jyutpin. Every push to `main` deploys automatically (Cloudflare Workers Builds).
- The owner may later move it to a subdomain of their personal domain, or wrap it as a native app (Capacitor).

## Who it's for and what matters

- The learner already reads Chinese characters and speaks Cantonese. The hard parts are Mandarin
  **pronunciation (pinyin and tones)** and **vocabulary that differs from colloquial Cantonese**
  (没有 vs 冇, 睡觉 vs 瞓覺, 走 = walk in Mandarin but run/leave in Cantonese).
- Every word shows English, Chinese, pinyin, an optional Cantonese equivalent and Jyutping, with
  **Mandarin and Cantonese audio** side by side.
- It's used mostly on a phone, often in short sessions, sometimes offline.
- Keep it simple to use and simple to maintain. One person, no build step.

## Stack

| Part | What | Where |
|---|---|---|
| App | One self-contained HTML page (HTML, CSS, vanilla JS). No framework, no bundler | `public/index.html` |
| Core words | 93 high-use words in 3 levels (verbs and connectors first), loaded by the Core words dialog. Rows: `[lvl, zh, py, en, yue, jp, note, sentence, sentence_en]` | `public/core-words.json` |
| Pinyin | `pinyin-pro` 3.28.2 (MIT), vendored so it works offline | `public/vendor/pinyin-pro.js` |
| Audio | Browser Web Speech API (`speechSynthesis`). `zh-CN` for Mandarin, `zh-HK` for Cantonese. Uses the device's voices, so there are no audio files | in `index.html` |
| Offline / installable | Service worker (network-first, falls back to cache) and web manifest | `public/sw.js`, `public/manifest.webmanifest`, icons in `public/` |
| API | Cloudflare Worker, only `/api/*` reaches it (`run_worker_first`) | `src/index.js` |
| Storage | One **Durable Object per user** (SQLite-backed, free plan), keyed by the Access email. No D1, no KV, nothing to provision | `Store` class in `src/index.js` |
| Auth | **Cloudflare Access** on the `/api` path only (the page itself is public for guest mode). The Worker reads `cf-access-authenticated-user-email`, or verifies the `Cf-Access-Jwt-Assertion` JWT when `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` are set, and returns 401 `access_required` otherwise | Cloudflare dashboard |
| Worker settings | `OWNER_EMAIL` (secret): whose words `/library.json` shares with guests. `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` (optional): turn on JWT verification | Worker → Settings → Variables and Secrets |
| Config | `wrangler.jsonc` (assets dir, DO binding `STORE`, migration `v1` `new_sqlite_classes: ["Store"]`) | repo root |

Deploy settings in Cloudflare: build command empty, deploy command `npx wrangler deploy`, preview builds off.

## API (all JSON; `/api/*` requires Access)

| Method and path | Does |
|---|---|
| `GET /library.json` | **Public.** `{ words }` of `OWNER_EMAIL`, without the `c` review state. Used by guest mode |
| `GET /api/login` | Redirects to `/`. The Sign in button opens it so Access shows its login page |
| `GET /api/data` | `{ words: Word[], stats: Stats }` for the signed-in user |
| `POST /api/words` | body `{ words: Word[] }`, upsert. **Skips a word if the stored copy has a newer `u`** |
| `DELETE /api/words/:id` | delete one word |
| `POST /api/stats` | body `Stats`, **merged per day by taking the max** (`days`, `newDays`, `newDaysL`, `prac`), returns the merged stats |
| `GET /api/me` | `{ email }` |

Storage keys inside the DO: `w:<id>` per word, `stats` for the stats object.

## Data model

```js
Word = {
  id: string,            // client-generated: Date.now().toString(36) + random
  zh: string,            // Mandarin word (usually simplified)
  en: string,            // English meaning
  py: string,            // pinyin with tone marks, syllables separated by spaces ("méi yǒu")
  yue?: string,          // colloquial Cantonese equivalent (often traditional, e.g. 冇)
  jp?: string,           // Jyutping for the Cantonese word ("mou5")
  note?: string,         // false friends, usage notes
  sents: [{ zh, en }],   // example sentences (pinyin generated when shown)
  c: { due, ivl, ease, reps, lapses, done? },   // speaking schedule (中→EN, EN→中, 粵→普); due = ms timestamp, 0 = new; done = mastered by hand
  cl?: { same as c },    // listening schedule (Listen mode); missing = new
  fav?: 0|1,            // favourite: shown with a star, "Practise favourites" uses these
  bl?: 0|1,             // backlog: left out of reviews and random practice until unchecked
  lvl?: 0|1|2|3,        // core level (1 basic functional, 2 reasoning/decisions, 3 nuance); 0/missing = your own word
  t: number,             // created (ms)
  u: number,             // last modified (ms), used for last-writer-wins on the server
}
Stats = { days: { "YYYY-MM-DD": reviews }, newDays: { "YYYY-MM-DD": newSpeakingCards }, newDaysL: { "YYYY-MM-DD": newListeningCards }, prac: { "YYYY-MM-DD": practiceCards } }  // pruned to 400 days
```

Backups (Download / Copy backup) use `{ v: 1, words, stats }`. Restore accepts pasted text or a file.
Backups from the earlier Claude-hosted version use the same format.

## How the client works (`public/index.html`)

The script is one block near the end of the file, grouped in sections with `/* ---------- name ---------- */` headers:

- **settings**: per device, in `localStorage['mp.settings']` (new words per day, speech rate, chosen voices, card direction, pinyin on the card front, autoplay, tone colours).
- **pinyin**: `autoPy()` (pinyin-pro), `toneOf()` reads the tone from the diacritics, `ruby()` and `pyLine()` render tone-coloured pinyin.
  If the stored `py` syllable count doesn't match the number of Han characters, the pinyin is shown as a plain line instead of above each character.
- **speech**: `speak(text, 'm'|'c')`. The Cantonese button reads `yue` if present, otherwise `zh`. Voice pickers live in Progress → Audio.
- **store** (offline-first sync):
  - Local copy: `jp.words`, `jp.stats`, plus an **outbox** of pending ops in `jp.outbox` (`put` / `del` / `stats`).
  - `putWord` / `delWord` / `saveStats` update local state, `enqueue` an op (coalesced per word id, puts batched), and `flush()` sends them in order.
  - `pull()` runs on load, on `online`, and when the tab becomes visible (at most every 15s). It flushes the outbox first and only replaces local words with server data once the outbox is empty.
  - Status chip in the header: Synced / Saving… / Offline · saved here / Sign in again (Access session expired: fetch uses `redirect:'manual'` and sees an `opaqueredirect`) / Login not set up (401).
- **guest mode**: a device that has never signed in (`jp.acct` not set) uses `jp.g.*` keys, no outbox, and loads `/library.json` when `/api/data` needs sign-in. Library words get `lib: 1` and keep the guest's own `c`. Once `/api/data` succeeds, it sets `jp.acct` and reloads into account mode. Devices that already had `jp.words` are treated as signed in.
- **scheduling**: simple SM-2, two tracks per word: speaking (`c`) and listening (`cl`). The review direction picks the track (`rk()`), and so do the Speaking/Listening switch in Words, the edit dialog and the Progress bars. Each track has its own new-per-day cap.
  Grades Again / Hard / Good / Easy. Again requeues the card about 3 cards later.
  New cards per day are capped by `newDays[today]`. Status: new (`due == 0`), learning, mastered (`ivl >= 21` days, or `c.done`).
  "Mastered · stop showing" on the card back, or "Mark as mastered" in the edit dialog, sets `c.done = 1`: the word leaves reviews and practice for good.
  "Move back to learning" in the edit dialog clears `done` and makes the word due now (`ivl = reps = 0`). Grading a word also clears `done`.
- **review**: four directions: 中→EN (optional pinyin on the front, `set.frontPy`), EN→中, 粵→普 (shows `yue || zh` and Jyutping and plays Cantonese; you answer in Mandarin), Listen (audio only). All share one schedule per word. Keyboard: Space/Enter flips, 1–4 grade. "Practise 10 words" (`practicePick`: unmastered words first, ordered core level 1, 2, 3, then own words; then mastered words in the same order; shuffled within each group) and "★ Practise favourites" (all favourites, shuffled; also in Words → ★ Favourites) don't change the schedule. The card back has ☆ Favourite, Backlog · not now and ✓ Mastered; the edit dialog has Favourite and Backlog checkboxes.
- **core words**: Words → Core words adds a level from `core-words.json`, skipping words already in the list (and tagging them with the level). With `set.coreFirst` (default on, Progress → Study) new cards are ordered by `lvl` (1→2→3→own), then date added. The level shows as an L1/L2/L3 tag in Words, is searchable as “l1”, and is editable in the word dialog.
- **word list**, **sentences**, **progress** (totals, streak counting review or practice days, 30-day chart stacking reviews and practice, new/learning/mastered mix), **add/edit dialog** (pinyin auto-fills until edited by hand), **bulk add** (`Chinese | English | Cantonese | Jyutping | Note` per line, `|` or tab, paste or a .txt file, skips words already in the list), **bulk add sentences** (Sentences tab: `Word | Chinese sentence | English` per line; attaches to the word whose `zh` matches, skips sentences already there, leaves unmatched lines in the box), **starter words** (17 Mandarin/Cantonese contrast pairs, in `STARTER`).
- Every value from user data goes through `esc()` before it joins HTML. Keep it that way.

## Design

Calm, phone-first study tool. Practice-paper look: characters sit on a 田字格 grid in red.
- Colours: white paper / ink-black night (follows the system light/dark setting via `light-dark()`), vermilion seal accent `#d23c2a`.
  Tone colours: 1 red, 2 green, 3 blue, 4 purple, neutral grey (can be turned off).
- Type: Noto Serif SC for Chinese, DM Sans for everything else (Google Fonts; falls back to system fonts offline).
- Layout: one column, max 640px. Tab bar at the bottom on phones, at the top above 760px. Touch targets 44px or more.
- Icon: white 拼 on vermilion (`public/icon-*.png`, `apple-touch-icon.png`, `favicon.png`).

## Working on it

- Local: `npm install`, then `npx wrangler dev`. Access isn't there locally, so add the header yourself:
  `curl -H 'cf-access-authenticated-user-email: you@example.com' localhost:8787/api/data`.
  For the browser, use a header-injecting extension or Playwright `extra_http_headers`.
- Check before pushing: `npx wrangler deploy --dry-run`.
- If you change the list of files in `SHELL` in `sw.js`, or need to force fresh caches, bump `CACHE` (`jyutpin-v1` → `v2`).
- Changing the Durable Object class name or storage needs a new entry in `migrations` in `wrangler.jsonc`. Never edit `v1`.
- Keep `public/index.html` self-contained, with no build step, unless the project deliberately moves to one.
  If it grows much bigger, the natural first split is `app.js` and `styles.css` beside it (both cached by the service worker).

## Known limitations and ideas

- **Auth trust**: unless `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, the Worker trusts the email header. That's only safe while Access covers `/api`.
- **Guest list is public**: anyone with the URL can read the owner's words (not their progress) through `/library.json`.
- **No delete tombstones**: if a word is deleted on one device while another device has an unsynced edit of it, the edit brings it back.
- **Audio quality depends on the device**: Cantonese needs a `zh-HK` voice installed (iOS: Settings → Accessibility → Spoken Content → Voices → Chinese (Hong Kong); Android: Google Text-to-speech → Cantonese).
  Possible upgrade: generate audio on the server (e.g. a TTS API in the Worker) and cache it.
- **Jyutping is typed by hand**: a library such as `to-jyutping` could fill it in automatically.
- **Polyphones**: pinyin-pro sometimes picks the wrong reading or tone (东西 comes out dōngxī where it should be dōngxi). The pinyin field is editable for this reason.
- Ideas the owner mentioned or that fit: example sentences shown as review cards, tags/decks, tone drills, typing practice, Cantonese-to-Mandarin "false friend" mode, a native app via Capacitor, a custom domain.
