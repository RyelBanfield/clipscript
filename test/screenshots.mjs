#!/usr/bin/env node
// Generates the curated screenshots used in README.md into docs/screenshots/.
//
//   npm run screenshots
//
// Uses the same temporary extension copy and 400x600 harness tab as the e2e
// suite (see test/helpers.mjs). Requires live YouTube access and Chrome for
// Testing:
//   CHROME_PATH        Chrome for Testing binary (or discovered automatically)
//   SCREENSHOTS_DIR    output directory (default: docs/screenshots)
//   SCREENSHOTS_SCALE  device scale factor for PNGs (default: 2, retina)
//   KEEP_E2E=1         keep the temporary profile/extension copy

import fs from 'node:fs';
import path from 'node:path';

import {
  ROOT,
  assertNoPageErrors,
  grantClipboard,
  gotoVideo,
  interceptPanelRequests,
  launchBrowser,
  makeWorkDir,
  openHarnessPage,
  prepareExtension,
  sleep,
  waitForPopup,
  waitForWorker,
} from './helpers.mjs';

const OUT_DIR = process.env.SCREENSHOTS_DIR
  ? path.resolve(process.env.SCREENSHOTS_DIR)
  : path.join(ROOT, 'docs', 'screenshots');
const SCALE = Number(process.env.SCREENSHOTS_SCALE || 2);

const VIDEO = 'aircAruvnKk'; // 3Blue1Brown, 30 caption languages
const VIDEO_TRACKS = 30; // 31 raw tracks; manual 'en' wins over ASR 'en'
const SINGLE_VIDEO = 'm1e5te8EUwM'; // ASR-only: single static 'English · Auto' track

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const work = makeWorkDir('clipscript-shots-');
  const { ext, extId } = prepareExtension(work, { harness: true });
  const browser = await launchBrowser({ ext, workDir: work });
  const written = [];
  let popup = null;
  let worker = null;

  const save = async (page, name) => {
    const file = path.join(OUT_DIR, name);
    await page.screenshot({ path: file });
    written.push(name);
    console.log(`  ✓ ${path.relative(ROOT, file)}`);
  };

  const openPopup = async (options = {}) => {
    const page = await openHarnessPage(browser, worker, extId, options);
    if (SCALE !== 1) {
      await page.setViewport({ width: 400, height: 600, deviceScaleFactor: SCALE });
    }
    return page;
  };

  const waitForThumb = (page) =>
    waitForPopup(page, (s) => s.thumbLoaded && s.thumbNaturalWidth > 0, {
      timeout: 10000,
      label: 'thumbnail loaded',
    });

  const closePage = async () => {
    if (!popup) return;
    await popup.close().catch(() => {});
    popup = null;
  };

  try {
    worker = await waitForWorker(browser);
    // Held for the lifetime of the run: detaching resets the clipboard grant.
    const clipboardGrant = await grantClipboard(browser, extId);

    const yt = await browser.newPage();
    await gotoVideo(yt, VIDEO);
    const mock = await interceptPanelRequests(yt);

    console.log('ClipScript screenshots');

    // ── Loading, ready, language menu, copy ────────────────────────────────
    try {
      mock.handler = async (info) => {
        if (!info.continuation && info.hl === 'en') await sleep(1600);
        return 'continue';
      };
      popup = await openPopup();
      await waitForPopup(popup, (s) => s.status === 'loading', {
        timeout: 3000,
        interval: 30,
        label: 'loading skeleton',
      });
      await sleep(320);
      await save(popup, 'loading-light.png');

      mock.handler = null;
      await waitForPopup(popup, (s) => s.status === 'ready', { timeout: 40000, label: 'ready' });
      await waitForThumb(popup);
      await sleep(420); // thumbnail fade-in
      await save(popup, 'ready-light.png');

      await popup.click('#lang-button');
      await waitForPopup(
        popup,
        (s) => s.langMenuOpen && s.focusedId === 'lang-search' && s.optionCount === VIDEO_TRACKS,
        { timeout: 2000, label: 'language menu' },
      );
      await sleep(320); // menu open animation
      await save(popup, 'menu-light.png');

      await popup.keyboard.type('german');
      await waitForPopup(
        popup,
        (s) => s.optionCount === 1 && s.activeOption === 'de' && s.searchValue === 'german',
        { timeout: 2000, label: 'filtered language menu' },
      );
      await sleep(260);
      await save(popup, 'menu-search-light.png');

      await popup.keyboard.press('Escape');
      await waitForPopup(popup, (s) => !s.langMenuOpen && s.focusedId === 'lang-button', {
        timeout: 1500,
        label: 'menu closed',
      });

      await popup.bringToFront();
      await popup.click('#copy-context');
      await waitForPopup(popup, (s) => s.copyContextCopied && s.toastVisible, {
        timeout: 3000,
        label: 'copied state',
      });
      await sleep(320); // toast fade/slide-in
      await save(popup, 'copied-light.png');
      assertNoPageErrors(popup);
    } finally {
      await closePage();
    }

    // ── Error state (mocked HTTP 500) ──────────────────────────────────────
    try {
      mock.handler = async () => ({ status: 500, body: '{}' });
      popup = await openPopup();
      await waitForPopup(popup, (s) => s.status === 'error', { timeout: 15000, label: 'error state' });
      await waitForThumb(popup);
      await sleep(220);
      await save(popup, 'error-light.png');
      assertNoPageErrors(popup);
    } finally {
      await closePage();
      mock.handler = null;
    }

    // ── Dark mode ──────────────────────────────────────────────────────────
    try {
      popup = await openPopup({ dark: true });
      await waitForPopup(popup, (s) => s.status === 'ready', { timeout: 40000, label: 'dark ready' });
      await waitForThumb(popup);
      await sleep(420);
      await save(popup, 'ready-dark.png');
      assertNoPageErrors(popup);
    } finally {
      await closePage();
    }

    // ── Empty state (not a YouTube tab) ────────────────────────────────────
    try {
      await yt.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      popup = await openPopup();
      await waitForPopup(popup, (s) => s.status === 'empty', { timeout: 5000, label: 'empty state' });
      await sleep(280);
      await save(popup, 'empty-light.png');
      assertNoPageErrors(popup);
    } finally {
      await closePage();
    }

    // ── Auto-generated captions only (single static language pill) ─────────
    try {
      await gotoVideo(yt, SINGLE_VIDEO);
      popup = await openPopup();
      await waitForPopup(popup, (s) => s.status === 'ready' && s.pickerStatic, {
        timeout: 40000,
        label: 'single-track ready',
      });
      await waitForThumb(popup);
      await sleep(420);
      await save(popup, 'single-track-light.png');
      assertNoPageErrors(popup);
    } finally {
      await closePage();
    }

    void clipboardGrant;
  } finally {
    await browser.close().catch(() => {});
    if (process.env.KEEP_E2E) {
      console.log(`  kept ${work}`);
    } else {
      try {
        fs.rmSync(work, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }

  console.log(`\n✓ wrote ${written.length} screenshots to ${path.relative(ROOT, OUT_DIR) || OUT_DIR}`);
}

main().catch((error) => {
  console.error(`\n✗ screenshots failed: ${(error && error.stack) || error}`);
  process.exitCode = 1;
});
