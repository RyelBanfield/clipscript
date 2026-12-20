<p align="center">
  <img src="icons/icon128.png" width="88" height="88" alt="ClipScript icon">
</p>

<h1 align="center">ClipScript</h1>

<p align="center">
  <strong>by <a href="https://rcbsoftware.com">RCB Software</a></strong><br>
  Copy any YouTube transcript — with the title, channel and link attached — in two clicks.<br>Ready to paste into ChatGPT.
</p>

<p align="center">
  <img src="docs/screenshots/ready-light.png" width="400" alt="ClipScript popup showing a YouTube video's transcript with Copy with context and Copy transcript buttons">
</p>

ClipScript is an open-source Chrome extension (Manifest V3) by [RCB Software](https://rcbsoftware.com) that reads the video in your active YouTube tab, fetches its full transcript — manual or auto-generated — and copies it in a format that's actually useful to an AI assistant. No build step, no account, no servers, no analytics. Your browser talks to YouTube directly, and the transcript goes straight to your clipboard.

## Quick start

ClipScript loads unpacked straight from this folder — there is nothing to build.

1. Open `chrome://extensions` in Chrome or Chromium (Chrome 102+).
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
4. Pin **ClipScript** from the Extensions (puzzle-piece) menu.
5. Open a YouTube video, click the ClipScript icon, then click **Copy with context**. Paste into ChatGPT.

## What you get

**Copy with context** produces a plain-text block with the video's title, channel, canonical URL and the full transcript, one paragraph per caption segment:

```text
Video: But what is a neural network? | Deep learning chapter 1
Channel: 3Blue1Brown
URL: https://www.youtube.com/watch?v=aircAruvnKk

Transcript:
[0:04] This is a 3. It's sloppily written and rendered at an extremely low resolution of 28x28 pixels, but your brain has no trouble recognizing it as a 3.

[0:14] And I want you to take a moment to appreciate how crazy it is that brains can do this so effortlessly.

…
```

**Copy transcript** copies just the transcript body (timestamps included when the Timestamps switch is on).

## Features

- **Two-click flow** — open the popup, the transcript loads automatically, click **Copy with context**.
- **Full transcripts** — follows continuation tokens until the end, so long videos arrive complete.
- **Manual and auto-generated captions** — every available track is listed; auto-generated ones are tagged **Auto**, and a video with only auto captions shows a static `English · Auto` pill.
- **Language picker with search** — all tracks, manual captions first then auto-generated, each sorted alphabetically. The initial track follows your browser language, then the video's original language. One click (or type + `Enter`) switches the transcript in place; your current transcript stays on screen until the new one arrives.
- **Timestamps on or off** — `[m:ss]` normally, `[h:mm:ss]` for videos an hour or longer, in both the viewer and the copied text. The preference is remembered between popups.
- **Click to seek** — click any timestamp chip to jump the video to that moment. The chips are keyboard-navigable (arrows, `Home`/`End`, `Enter`).
- **Clear states** — a loading skeleton, friendly explanation panels for restricted, unavailable or caption-less videos, **Try again** buttons for transient failures (HTTP 429/5xx, timeouts, offline), and a "No transcript for this video" state when there are no captions. Failed language switches explain what happened and keep the current transcript usable.
- **Light and dark** — follows your system theme with a palette designed for both.
- **Accessible** — combobox/listbox language picker with live search, visible focus states, ARIA live toast, roving tabindex in the transcript, and reduced-motion support.
- **Private by design** — three permissions, no host permissions, no background worker, no third-party code at runtime.

## Screenshots

All screenshots are real captures of the popup at 400 × 600.

| | |
| :---: | :---: |
| <img src="docs/screenshots/copied-light.png" width="360" alt="Copy with context button turned green with a Copied confirmation toast"><br>**Copy with context** — the button confirms and a toast sums it up |
| <img src="docs/screenshots/menu-light.png" width="360" alt="Language picker open with a search box and a list of caption languages"><br>**Language picker** — every track, manual captions first |
| <img src="docs/screenshots/menu-search-light.png" width="360" alt="Language picker filtered to German after typing in the search box"><br>**Search** — filter 30 tracks down to one |
| <img src="docs/screenshots/loading-light.png" width="360" alt="Skeleton loading state of the popup"><br>**Loading** — skeleton placeholders while the transcript arrives |
| <img src="docs/screenshots/ready-dark.png" width="360" alt="ClipScript popup in dark mode"><br>**Dark mode** — follows the system color scheme |
| <img src="docs/screenshots/single-track-light.png" width="360" alt="ClipScript showing an English · Auto static pill for an auto-generated-only video"><br>**Auto captions only** — a static `English · Auto` pill replaces the picker |
| <img src="docs/screenshots/error-light.png" width="360" alt="Error panel saying YouTube is having trouble with a Try again button"><br>**Errors** — plain-language explanation and retry |
| <img src="docs/screenshots/empty-light.png" width="360" alt="Empty state with three steps to open a YouTube video"><br>**Not on a video** — shows what to do instead of failing |

## How it works

ClipScript is vanilla JavaScript ES modules — no bundler, no framework, no runtime dependencies.

1. **Find the video.** On open, the popup reads the active tab's URL (`activeTab`), parses the 11-character video ID (watch pages, Shorts, `/live`, `/embed`, `youtu.be`, `m.youtube.com`, `music.youtube.com`), and shows the empty state when there isn't one.
2. **Read the page context.** `chrome.scripting.executeScript({ world: "MAIN" })` injects a small self-contained function into the YouTube tab. It reads the live player's response (`#movie_player.getPlayerResponse()`, with `ytInitialPlayerResponse` and a fresh `/watch` page fetch as fallbacks) for the title, channel, duration, caption track list, default caption language and playability status.
3. **Fetch the transcript.** A second injected function calls the same endpoint YouTube's own modern transcript panel uses:
   `POST /youtubei/v1/get_panel?prettyPrint=false` with `panelId: "PAmodern_transcript_view"`, a base64 protobuf `params` field (video ID in field 149, inner field 3 = 2) and the page's own Innertube context from `ytcfg` (so no API key or login is needed). The `hl` context field selects the caption track. Unlike `/api/timedtext`, this works for both manual and auto-generated captions without a PoToken.
4. **Follow continuations.** If the response contains a continuation token, it is chained until the transcript ends (capped at 25 pages, stopping on any repeated token). Both the modern `transcriptSegmentViewModel` and legacy `transcriptSegmentRenderer` shapes are parsed.
5. **Pick a language.** Caption tracks are de-duplicated by code (manual captions win over auto-generated for the same code), labelled with `Intl.DisplayNames`, and ordered: your browser language → the video's default caption language → remaining manual tracks → auto-generated tracks. Some rare language codes are rejected by YouTube with HTTP 400; ClipScript transparently tries the next candidate language (up to four attempts) before showing an error.
6. **Render and copy.** Timestamp chips call `player.seekTo(seconds, true)` on the matching player. Copy uses `navigator.clipboard.writeText` with a hidden-textarea `execCommand("copy")` fallback. The Timestamps switch is the only thing ever written to `chrome.storage.local`.

## Permissions and privacy

| Permission | Why it's needed |
| --- | --- |
| `activeTab` | Read the current tab's URL and act on that tab only after you click the ClipScript icon. |
| `scripting` | Run three small, self-contained functions in the YouTube tab's own page context (read video info, fetch the transcript, seek the player). |
| `storage` | Remember the Timestamps switch (a single boolean) locally. |

- **No host permissions, no content scripts, no background service worker, no optional permissions.**
- **No data collection, analytics, telemetry, ads or accounts.** Nothing is sent to the developer or any third party — there is no server.
- **Everything stays in your browser.** The only network requests are to YouTube: the transcript endpoint called from the YouTube tab, and the video's public thumbnail image (`i.ytimg.com`) shown in the popup.
- **No remote code.** All code ships inside the extension folder; the only npm package is `puppeteer-core`, a dev dependency used by the test suite.
- Copied text lives only on your system clipboard, where you put it.

## Limitations

- **YouTube can change its internals.** Transcripts come from YouTube's own web endpoint (`get_panel`), which is not a versioned public API. If YouTube changes the response shape, ClipScript may need an update. When something unexpected comes back, you'll see an explanatory error with **Try again** rather than a silent failure.
- **Some videos have no transcript.** Videos with captions disabled, live streams that haven't been processed, private, removed, members-only or region-restricted videos show a specific message (e.g. "No transcript for this video", "This video is restricted", "Live videos don't have a transcript yet").
- **Captions are YouTube's.** Auto-generated captions can contain recognition errors and sparse punctuation. ClipScript doesn't translate transcripts; it switches between the caption tracks YouTube provides. Timestamps are chunky, paragraph-level timestamps, not word-level alignment.
- **Rare language tracks may fail.** A few language codes are rejected by YouTube (`HTTP 400`). ClipScript falls back to the next candidate track; if a language switch fails, the current transcript stays in place with a toast explaining why.
- **Desktop Chrome, English UI.** Built and tested for desktop Chrome/Chromium 102+ (tested on Chrome for Testing 159). The popup is a fixed 400 × 600 panel, and interface copy is English.

## Development

No build step — edit the files, then click the reload icon for ClipScript on `chrome://extensions`. Source layout:

```text
clipscript/
├─ manifest.json           MV3 manifest (activeTab, scripting, storage)
├─ popup.html              popup DOM + inline SVG icon sprite
├─ popup.css               light/dark design tokens, layout, states
├─ popup.js                popup controller (load, language menu, copy, seek, toast)
├─ src/
│  ├─ lib.js               pure helpers (URL parsing, tracks, ranking, formatting)
│  └─ page-fns.js          self-contained functions injected into the YouTube tab
├─ fonts/                  bundled Geist Variable & Geist Mono (SIL OFL 1.1)
├─ icons/                  16 / 32 / 48 / 128 px icons + icon.svg
├─ test/
│  ├─ lib.test.mjs         unit tests for pure helpers
│  ├─ page-fns.test.mjs    injected functions against a mocked DOM/fetch
│  ├─ integrity.test.mjs   manifest, HTML/CSS/JS wiring and security checks
│  ├─ helpers.mjs          Chrome for Testing + raw CDP helpers
│  ├─ e2e.mjs              live end-to-end suite (tab harness + real popup)
│  ├─ screenshots.mjs      regenerates docs/screenshots/
│  └─ fixtures/            sample get_panel response
├─ docs/screenshots/       screenshots used in this README
├─ package.json
└─ README.md
```

### Tests

```bash
npm install        # installs puppeteer-core (dev-only) for the browser tests
npm test           # 44 unit + integrity tests, no browser or network needed
npm run test:e2e   # 28 live end-to-end checks against YouTube
npm run test:all   # both
npm run screenshots  # regenerate docs/screenshots/ (2x PNGs)
```

**Unit and integrity tests** (`npm test`) run on Node's built-in test runner and cover transcript/copy formatting, URL and language ranking, the injected page functions with a mocked DOM and fetch, and contract checks on the manifest, HTML, CSS and sprite references.

**End-to-end tests** (`npm run test:e2e`) need live network access to YouTube and a Chrome for Testing binary. The runner prints the binary it uses; it looks at `CHROME_PATH`, then a Chrome for Testing cache under the temp `opencode` folder or Puppeteer's cache, then a system Chrome. To install one explicitly:

```bash
npx browsers install chrome@stable --path "/path/to/temp/opencode/cft"
export CHROME_PATH="/path/to/temp/opencode/cft/chrome/<build>/<platform>/..."
```

Two suites run:

- **Tab harness (21 checks)** — `popup.html` is opened in a normal 400 × 600 tab so every pixel can be driven with real mouse and keyboard input: loading skeleton and layout, ready state, both copy buttons and clipboard payloads, timestamp toggle and persistence, menu search/navigation, switching to German and back, switch failures and retry, failed HTTP responses, seeking and roving tabindex, dark mode, no-transcript and network errors, HTTP 400 fallback to the next language, a video with only auto-generated captions, and both empty states. `get_panel` requests are intercepted to simulate failures.
- **Real popup (7 checks)** — the actual toolbar popup is opened with `chrome.action.openPopup()` and driven over raw CDP: opening and loading, copying both formats through the real clipboard, timestamp persistence across reopening, switching to French and back via search + `Enter`, a fresh reopen, and a single-track auto-caption video.

The shipped extension requests no host permissions, so the tests never modify this folder: they copy the extension into a temporary directory and add a test-only `host_permissions` entry for `youtube.com` plus a tiny service worker so the harness can open tabs and the popup. (Without `activeTab` being granted by a real toolbar click, that host permission is what lets the test copy read the YouTube tab and inject scripts.) The temp copy and browser profile are removed afterwards.

Useful environment variables: `E2E_ONLY=tab|real` runs one suite, `KEEP_E2E=1` keeps the temporary profile, `E2E_SHOTS=1` saves step screenshots to the temp `opencode/e2e-shots/` folder, and `E2E_DEBUG=1` prints stack traces and failed screenshot messages. `npm run screenshots` accepts `SCREENSHOTS_DIR` and `SCREENSHOTS_SCALE=1` for 1x output.

Because the end-to-end suite runs against live YouTube, it needs an internet connection and may need a re-run if YouTube is temporarily slow or rate-limiting. Unit tests never touch the network.

## License

MIT License — © 2026 [RCB Software](https://rcbsoftware.com). Bundled Geist and Geist Mono fonts are licensed under the SIL Open Font License 1.1 (see [`fonts/geist-OFL.txt`](fonts/geist-OFL.txt)).
