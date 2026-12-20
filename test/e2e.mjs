#!/usr/bin/env node
// End-to-end tests against live YouTube using Chrome for Testing.
//
//   npm run test:e2e
//
// Two suites run:
//   1. "tab harness" — popup.html opened in a 400x600 tab so every pixel is
//      reachable with real mouse/keyboard input. Covers rendering, menu,
//      language switching, seek, copying, persistence, dark mode, empty and
//      failure states. Transcript requests are intercepted for failure states.
//   2. "real popup" — the actual toolbar popup opened via
//      chrome.action.openPopup() and driven through raw CDP (puppeteer cannot
//      attach to popup targets). Covers the production code path end to end.
//
// Environment:
//   CHROME_PATH    Chrome for Testing binary (default: discovered under
//                  <tmp>/opencode/cft or puppeteer's cache)
//   KEEP_E2E=1     keep temporary profiles/copies (path is printed)
//   E2E_ONLY=tab|real   run a single suite
//   E2E_SHOTS=1    save screenshots to <tmp>/opencode/e2e-shots/
//   E2E_DEBUG=1    print stack traces for failed steps

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  TMP_ROOT,
  assertNoPageErrors,
  closeRealPopup,
  compact,
  findChrome,
  gotoVideo,
  grantClipboard,
  interceptPanelRequests,
  launchBrowser,
  makeWorkDir,
  openHarnessPage,
  openRealPopup,
  prepareExtension,
  readClipboard,
  readPopup,
  sleep,
  waitForPopup,
  waitForWorker,
} from './helpers.mjs';

const VIDEO = 'aircAruvnKk';
const VIDEO_TITLE = 'But what is a neural network? | Deep learning chapter 1';
const VIDEO_CHANNEL = '3Blue1Brown';
const VIDEO_DURATION = '18:40';
const VIDEO_TRACKS = 30; // 31 caption tracks, manual 'en' wins over ASR 'en'

const SINGLE_VIDEO = 'm1e5te8EUwM';
const SINGLE_TITLE = 'Why International Students Struggle to Get a Job in Germany';
const SINGLE_CHANNEL = 'Max Yoko';
const SINGLE_DURATION = '9:10';

const SHOTS_DIR = path.join(TMP_ROOT, 'e2e-shots');
const results = [];

async function shot(target, name) {
  if (!process.env.E2E_SHOTS) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  try {
    if (typeof target.screenshot === 'function') {
      await target.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
    }
  } catch (error) {
    if (process.env.E2E_DEBUG) console.log(`  screenshot ${name} failed: ${error && error.message}`);
  }
}

async function step(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  ✗ ${name} (${Date.now() - started}ms)`);
    if (process.env.E2E_DEBUG && error && error.stack) console.log(error.stack);
    throw error;
  }
}

function cleanupWork(work) {
  if (process.env.KEEP_E2E) {
    console.log(`  kept ${work}`);
    return;
  }
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

// ── Suite 1: tab harness at 400x600 ─────────────────────────────────────────

async function runHarnessSuite() {
  const work = makeWorkDir('clipscript-e2e-ui-');
  const { ext, extId } = prepareExtension(work, { harness: true });
  const browser = await launchBrowser({ ext, workDir: work });
  let popup = null;
  let yt = null;

  try {
    const worker = await waitForWorker(browser);
    const clipboardGrant = await grantClipboard(browser, extId);

    yt = await browser.newPage();
    await gotoVideo(yt, VIDEO);
    const mock = await interceptPanelRequests(yt);

    let ready = null;
    let englishFirstText = '';
    let englishStats = '';
    let contextClipboard = '';

    await step('loading: skeleton renders in a 400x600 viewport while transcript loads', async () => {
      mock.handler = async (info) => {
        if (!info.continuation && info.hl === 'en') await sleep(1500);
        return 'continue';
      };
      popup = await openHarnessPage(browser, worker, extId);
      const loading = await waitForPopup(popup, (s) => s.status === 'loading', {
        timeout: 3000,
        interval: 30,
        label: 'loading skeleton',
      });
      assert.deepEqual(loading.viewport, [400, 600]);
      assert.ok(loading.rects.loadingFooter, 'loading footer exists');
      assert.ok(loading.rects.loadingFooter.top >= 500, 'loading footer is pinned to the bottom');
      assert.ok(loading.rects.loadingFooter.bottom <= 600, 'loading footer fits the viewport');
      assert.equal(loading.footerHidden, true, 'real footer is hidden while loading');
      await shot(popup, '01-loading-light');
    });

    await step('ready: metadata, English track, timestamps, stats and 400x600 layout', async () => {
      mock.handler = null;
      ready = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'ready state',
      });
      assert.deepEqual(ready.viewport, [400, 600]);
      assert.equal(ready.bodyBg, 'rgb(247, 246, 242)', 'light color scheme');
      assert.equal(ready.title, VIDEO_TITLE);
      assert.equal(ready.channel, VIDEO_CHANNEL);
      assert.equal(ready.duration, VIDEO_DURATION);
      assert.equal(ready.langLabel, 'English');
      assert.equal(ready.pickerHidden, false);
      assert.equal(ready.pickerStatic, false);
      assert.equal(ready.langDisabled, false);
      assert.equal(ready.langExpanded, 'false');
      assert.ok(ready.segCount > 60, `expected a long transcript, got ${ready.segCount} segments`);
      assert.equal(ready.tsCount, ready.segCount, 'every segment has a timestamp chip');
      assert.match(ready.firstTs, /^\d+:\d\d$/, 'timestamps use m:ss for an 18 minute video');
      assert.match(ready.stats, /^[\d,]+ words · ~\d+ min read$/);
      assert.equal(ready.footerHidden, false);
      assert.equal(ready.overlayVisible, false);
      assert.equal(ready.copyContextLabel, 'Copy with context');
      assert.equal(ready.copyPlainLabel, 'Copy transcript');
      assert.equal(ready.copyContextDisabled, false);
      assert.equal(ready.copyPlainDisabled, false);
      assert.equal(ready.docScrollWidth, 400, 'no horizontal overflow');
      assert.equal(ready.docScrollHeight, 600, 'no vertical overflow');
      assert.ok(ready.rects.footer.bottom === 600, 'footer reaches the bottom edge exactly');
      assert.ok(ready.rects.footer.top >= 500, 'footer stays compact');
      assert.ok(ready.rects.copyContext.bottom <= 600 && ready.rects.copyPlain.bottom <= 600);
      assert.ok(ready.rects.transcriptCard.top >= ready.rects.toolbar.bottom, 'card below toolbar');
      assert.ok(ready.rects.transcriptCard.bottom <= ready.rects.footer.top, 'card above footer');
      assert.ok(ready.scrollHeight > ready.clientHeight, 'transcript is scrollable');
      assert.equal(ready.toastVisible, false);

      const withThumb = await waitForPopup(
        popup,
        (s) => s.thumbLoaded && s.thumbNaturalWidth > 0,
        { timeout: 8000, label: 'thumbnail loaded' },
      );
      assert.equal(withThumb.thumbFailed, false);
      await sleep(350); // let the thumbnail fade-in finish
      await shot(popup, '02-ready-light');
      assertNoPageErrors(popup);

      englishFirstText = ready.firstText;
      englishStats = ready.stats;
    });

    await step('copy: "Copy with context" copies title, channel, URL and timestamped transcript', async () => {
      await popup.bringToFront();
      await popup.click('#copy-context');
      const copied = await waitForPopup(popup, (s) => s.copyContextCopied && s.toastVisible, {
        timeout: 3000,
        label: 'copied state',
      });
      assert.equal(copied.copyContextLabel, 'Copied!');
      assert.equal(copied.copyPlainCopied, false);
      assert.equal(copied.toastText, 'Copied with title & link — ready to paste');
      assert.equal(copied.toastError, false);
      assert.ok(
        copied.rects.toast.left >= 0 && copied.rects.toast.right <= 400,
        'toast horizontally inside the popup',
      );
      assert.ok(
        copied.rects.toast.top >= 0 && copied.rects.toast.bottom <= 600,
        'toast vertically inside the popup',
      );
      assert.ok(copied.rects.toast.height <= 40, 'toast fits on one line');
      await shot(popup, '03-copied-light');

      contextClipboard = await readClipboard(popup);
      const header = contextClipboard.split('\n').slice(0, 5).join('\n');
      assert.equal(
        header,
        `Video: ${VIDEO_TITLE}\nChannel: ${VIDEO_CHANNEL}\nURL: https://www.youtube.com/watch?v=${VIDEO}\n\nTranscript:`,
      );
      const body = contextClipboard.split('\n\nTranscript:\n')[1];
      assert.ok(body, 'context clipboard contains the transcript body');
      const paragraphs = body.split('\n\n');
      assert.equal(paragraphs.length, ready.segCount, 'one paragraph per segment');
      for (const paragraph of [paragraphs[0], paragraphs[paragraphs.length - 1]]) {
        assert.match(paragraph, /^\[\d+:\d\d\] \S/, 'each paragraph starts with [m:ss]');
      }
      assert.equal(/^\[\d+:\d\d\]/.test(paragraphs[0]), true);
      assert.equal(/\n\[\d+:\d\d:\d\d\] /.test(`\n${body}`), false, 'no hour format under 1h');
      assert.ok(contextClipboard.length > 5000, 'full transcript copied, not a preview');

      const reverted = await waitForPopup(
        popup,
        (s) => !s.copyContextCopied && !s.toastVisible && s.copyContextLabel === 'Copy with context',
        { timeout: 5000, label: 'copied state reverts' },
      );
      assert.equal(reverted.copyContextLabel, 'Copy with context');
    });

    await step('copy: "Copy transcript" copies the raw timestamped transcript only', async () => {
      await popup.click('#copy-plain');
      const copied = await waitForPopup(popup, (s) => s.copyPlainCopied && s.toastVisible, {
        timeout: 3000,
        label: 'plain copied state',
      });
      assert.equal(copied.copyPlainLabel, 'Copied!');
      assert.equal(copied.copyContextCopied, false);
      assert.equal(copied.toastText, 'Transcript copied');
      const plain = await readClipboard(popup);
      assert.equal(plain, contextClipboard.split('\n\nTranscript:\n')[1]);
      assert.equal(plain.includes('Video:'), false);
      assert.match(plain, /^\[\d+:\d\d\] /);
    });

    await step('timestamps: toggle off hides chips, strips timestamps from copy and persists', async () => {
      await popup.click('#ts-toggle');
      const off = await waitForPopup(popup, (s) => s.timestamps === false, {
        timeout: 2000,
        label: 'timestamps off',
      });
      assert.equal(off.tsCount, 0);
      assert.equal(off.noTs, true);
      assert.equal(off.segCount, ready.segCount);
      assert.equal(off.copyContextCopied, false, 'copy state resets when the transcript changes');
      assert.equal(off.copyPlainCopied, false);
      await sleep(120);
      assert.deepEqual(
        await popup.evaluate(() => chrome.storage.local.get({ timestamps: true })),
        { timestamps: false },
      );

      await popup.click('#copy-plain');
      await waitForPopup(popup, (s) => s.copyPlainCopied && s.toastVisible, {
        timeout: 3000,
        label: 'plain copied without timestamps',
      });
      const raw = await readClipboard(popup);
      const parts = raw.split('\n\n');
      assert.equal(parts.length, ready.segCount);
      assert.equal(parts[0], englishFirstText);
      assert.equal(parts[parts.length - 1], ready.lastText);
      assert.equal(/\[\d+:\d\d\]/.test(raw), false, 'no timestamp brackets in copied text');
      assert.equal(raw.includes('Video:'), false);
    });

    await step('timestamps: preference survives closing and reopening the popup', async () => {
      await popup.close();
      popup = await openHarnessPage(browser, worker, extId);
      const reopened = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'reopened ready',
      });
      assert.equal(reopened.timestamps, false);
      assert.equal(reopened.tsCount, 0);
      assert.equal(reopened.langLabel, 'English');
      await sleep(120);
      assert.deepEqual(
        await popup.evaluate(() => chrome.storage.local.get({ timestamps: true })),
        { timestamps: false },
      );

      await popup.click('#ts-toggle');
      const on = await waitForPopup(popup, (s) => s.timestamps === true && s.tsCount === s.segCount, {
        timeout: 2000,
        label: 'timestamps back on',
      });
      assert.equal(on.noTs, false);
      assert.equal(on.tsCount, ready.segCount);
      await sleep(120);
      assert.deepEqual(
        await popup.evaluate(() => chrome.storage.local.get({ timestamps: true })),
        { timestamps: true },
      );
      ready = on;
    });

    await step('language menu: opens with search, 30 tracks, English selected and fits the viewport', async () => {
      await popup.click('#lang-button');
      const open = await waitForPopup(popup, (s) => s.langMenuOpen, {
        timeout: 2000,
        label: 'menu open',
      });
      assert.equal(open.focusedId, 'lang-search');
      assert.equal(open.searchHidden, false);
      assert.equal(open.optionCount, VIDEO_TRACKS);
      assert.equal(open.selectedOption, 'en');
      assert.equal(open.activeOption, 'en');
      assert.equal(open.activeDescendant, 'lang-opt-7');
      assert.equal(open.langExpanded, 'true');
      assert.equal(open.optionCodes[0], 'ar');
      assert.equal(open.optionCodes[7], 'en');
      assert.equal(
        await popup.evaluate(
          () =>
            document.getElementById(
              document.getElementById('lang-search').getAttribute('aria-activedescendant'),
            ).dataset.code,
        ),
        'en',
      );
      assert.ok(open.rects.langMenu.top >= open.rects.langButton.bottom, 'menu below button');
      assert.ok(open.rects.langMenu.left >= 0 && open.rects.langMenu.right <= 400);
      assert.ok(open.rects.langMenu.bottom <= 600);
      assert.ok(open.rects.langMenu.bottom <= open.rects.footer.top, 'menu never covers the footer');
      await sleep(260); // let the open animation finish
      await shot(popup, '04-menu-light');
    });

    await step('language menu: arrow navigation, search caret keys, live search filtering', async () => {
      await popup.keyboard.press('ArrowDown');
      let s = await waitForPopup(popup, (x) => x.activeOption === 'fil', {
        timeout: 1500,
        label: 'ArrowDown -> Filipino',
      });
      assert.equal(s.selectedOption, 'en', 'moving the active option does not change selection');
      await popup.keyboard.press('ArrowUp');
      await waitForPopup(popup, (x) => x.activeOption === 'en', { timeout: 1500, label: 'ArrowUp' });

      // Home/End belong to the search field while it has focus (text caret
      // movement), so they must not jump the active option.
      await popup.keyboard.press('End');
      await popup.keyboard.press('Home');
      await sleep(140);
      s = await readPopup(popup);
      assert.equal(s.focusedId, 'lang-search');
      assert.equal(s.activeOption, 'en', 'Home/End leave the active option alone in the search field');
      assert.equal(s.activeDescendant, 'lang-opt-7');

      await popup.keyboard.type('germ');
      s = await waitForPopup(popup, (x) => x.optionCount === 1 && x.optionCodes[0] === 'de', {
        timeout: 1500,
        label: 'search "germ"',
      });
      assert.equal(s.searchValue, 'germ');
      assert.equal(s.activeOption, 'de');
      assert.equal(s.selectedOption, null);
      assert.equal(s.activeDescendant, 'lang-opt-0');
      await sleep(200);
      await shot(popup, '05-menu-search-light');

      for (let i = 0; i < 4; i += 1) await popup.keyboard.press('Backspace');
      await waitForPopup(popup, (x) => x.optionCount === VIDEO_TRACKS, {
        timeout: 1500,
        label: 'search cleared',
      });

      await popup.keyboard.type('zzzz');
      s = await waitForPopup(popup, (x) => x.optionCount === 0 && x.langEmptyShown, {
        timeout: 1500,
        label: 'no matching languages',
      });
      assert.deepEqual(s.optionCodes, []);
      await popup.keyboard.press('Enter'); // must be a no-op, not a crash or selection
      await sleep(180);
      s = await readPopup(popup);
      assert.equal(s.langMenuOpen, true);
      assert.equal(s.langLabel, 'English');

      for (let i = 0; i < 4; i += 1) await popup.keyboard.press('Backspace');
      await waitForPopup(popup, (x) => x.optionCount === VIDEO_TRACKS, {
        timeout: 1500,
        label: 'search cleared again',
      });
    });

    await step('language switch: search + Enter shows "Loading German…" overlay, then German transcript', async () => {
      mock.handler = async (info) => {
        if (info.hl === 'de') await sleep(1100);
        return 'continue';
      };
      const hitsBefore = mock.hits.length;
      await popup.keyboard.type('german');
      const filtered = await waitForPopup(
        popup,
        (x) => x.optionCount === 1 && x.activeOption === 'de',
        { timeout: 1500, label: 'search "german"' },
      );
      assert.deepEqual(filtered.optionCodes, ['de']);
      assert.deepEqual(filtered.optionLabels, ['German']);

      await popup.keyboard.press('Enter');
      const overlay = await waitForPopup(popup, (x) => x.overlayVisible, {
        timeout: 1200,
        interval: 25,
        label: 'switch overlay',
      });
      assert.equal(overlay.overlayText, 'Loading German…');
      assert.equal(overlay.langLabel, 'English', 'old transcript stays visible until the new one lands');
      assert.equal(overlay.segCount, ready.segCount);
      assert.equal(overlay.scrollInert, true);
      assert.equal(overlay.langMenuOpen, false);
      assert.equal(overlay.pickerBusy, true);
      assert.equal(overlay.langExpanded, 'false');
      assert.equal(overlay.focusedId, 'lang-button');
      assert.equal(
        await popup.evaluate(() => document.getElementById('transcript-scroll').getAttribute('aria-hidden')),
        'true',
      );
      assert.equal(
        await popup.evaluate(
          () => document.getElementById('transcript-card').getAttribute('aria-busy'),
        ),
        'true',
      );
      await shot(popup, '06-switching-light');

      const de = await waitForPopup(
        popup,
        (x) => !x.overlayVisible && x.langLabel === 'German' && !x.pickerBusy && x.segCount > 20,
        { timeout: 25000, label: 'German transcript' },
      );
      assert.equal(de.scrollInert, false);
      assert.equal(de.pickerBusy, false);
      assert.equal(de.focusedId, 'lang-button');
      assert.equal(de.langExpanded, 'false');
      assert.notEqual(de.firstText, englishFirstText);
      assert.notEqual(de.stats, englishStats);
      assert.equal(de.tsCount, de.segCount);
      assert.match(de.stats, /^[\d,]+ words · ~\d+ min read$/);
      assert.equal(
        await popup.evaluate(
          () => document.getElementById('transcript-card').getAttribute('aria-busy'),
        ),
        'false',
      );

      const germanHits = mock.hits.slice(hitsBefore).filter((h) => h.hl === 'de');
      assert.ok(germanHits.length >= 1, 'request carried hl=de');
      assert.equal(germanHits[0].panelId, 'PAmodern_transcript_view');
      assert.equal(typeof germanHits[0].params, 'string');
      assert.ok(germanHits[0].params.length > 10);
      mock.handler = null;
      await sleep(260);
      await shot(popup, '07-german-light');
    });

    await step('language switch: mouse selection returns to English', async () => {
      await popup.click('#lang-button');
      await waitForPopup(popup, (s) => s.langMenuOpen && s.focusedId === 'lang-search', {
        timeout: 2000,
        label: 'menu open for English',
      });
      await popup.keyboard.type('english');
      const only = await waitForPopup(popup, (s) => s.optionCount === 1 && s.optionCodes[0] === 'en', {
        timeout: 1500,
        label: 'search "english"',
      });
      assert.deepEqual(only.optionLabels, ['English']);
      assert.equal(only.activeOption, 'en');

      await popup.click('.lang-option');
      const en = await waitForPopup(
        popup,
        (s) =>
          !s.overlayVisible &&
          !s.pickerBusy &&
          s.langLabel === 'English' &&
          s.firstText === englishFirstText,
        { timeout: 25000, label: 'English restored' },
      );
      assert.equal(en.langMenuOpen, false);
      assert.equal(en.stats, englishStats);
      assert.equal(en.tsCount, en.segCount);
      assert.equal(en.langExpanded, 'false');
      assert.equal(en.focusedId, 'lang-button');
    });

    await step('language menu: Escape restores focus, outside click closes without switching', async () => {
      await popup.click('#lang-button');
      await waitForPopup(popup, (s) => s.langMenuOpen, { timeout: 2000, label: 'menu open (Escape)' });
      await popup.keyboard.press('Escape');
      const closed = await waitForPopup(popup, (s) => !s.langMenuOpen, {
        timeout: 1500,
        label: 'Escape closes menu',
      });
      assert.equal(closed.langExpanded, 'false');
      assert.equal(closed.focusedId, 'lang-button');

      // The language button is focusable: Enter reopens the menu on the search field.
      await popup.keyboard.press('Enter');
      await waitForPopup(popup, (s) => s.langMenuOpen && s.focusedId === 'lang-search', {
        timeout: 2000,
        label: 'Enter reopens menu',
      });
      await popup.click('#video-title');
      const outside = await waitForPopup(popup, (s) => !s.langMenuOpen, {
        timeout: 1500,
        label: 'outside click closes menu',
      });
      assert.equal(outside.langLabel, 'English');
      assert.equal(outside.langExpanded, 'false');
      assert.equal(outside.toastVisible, false);
    });

    await step('language switch failure: HTTP 500 keeps the transcript, explains, and a retry succeeds', async () => {
      mock.handler = async (info) => (info.hl === 'fr' ? { status: 500, body: '{}' } : 'continue');
      await popup.click('#lang-button');
      await waitForPopup(popup, (s) => s.langMenuOpen, { timeout: 2000, label: 'menu open (fr)' });
      await popup.keyboard.type('french');
      await waitForPopup(popup, (s) => s.optionCount === 1 && s.activeOption === 'fr', {
        timeout: 1500,
        label: 'search "french"',
      });
      await popup.keyboard.press('Enter');
      const failed = await waitForPopup(
        popup,
        (s) => s.toastVisible && s.toastError && !s.overlayVisible && !s.pickerBusy,
        { timeout: 6000, label: 'French failure toast' },
      );
      assert.equal(failed.toastText, "Couldn't load French. Try again.");
      assert.equal(failed.langLabel, 'English');
      assert.equal(failed.segCount, ready.segCount);
      assert.equal(failed.firstText, englishFirstText);
      assert.equal(failed.copyContextDisabled, false, 'current transcript stays usable');
      assert.equal(failed.focusedId, 'lang-button');
      await shot(popup, '08-switch-error-light');
      await waitForPopup(popup, (s) => !s.toastVisible, {
        timeout: 5000,
        label: 'failure toast clears',
      });

      // Same language again, now without the mocked failure: it should load.
      mock.handler = null;
      await popup.click('#lang-button');
      await waitForPopup(popup, (s) => s.langMenuOpen && s.focusedId === 'lang-search', {
        timeout: 2000,
        label: 'menu open (fr retry)',
      });
      await popup.keyboard.type('french');
      await waitForPopup(popup, (s) => s.optionCount === 1 && s.activeOption === 'fr', {
        timeout: 1500,
        label: 'search "french" retry',
      });
      await popup.keyboard.press('Enter');
      const fr = await waitForPopup(
        popup,
        (s) => !s.overlayVisible && !s.pickerBusy && s.langLabel === 'French' && s.segCount > 20,
        { timeout: 25000, label: 'French transcript' },
      );
      assert.notEqual(fr.firstText, englishFirstText);
      assert.equal(fr.toastVisible, false, 'successful retry shows no error toast');

      // Return to English for the remaining checks.
      await popup.click('#lang-button');
      await waitForPopup(popup, (s) => s.langMenuOpen && s.focusedId === 'lang-search', {
        timeout: 2000,
        label: 'menu open (English)',
      });
      await popup.keyboard.type('english');
      await waitForPopup(popup, (s) => s.optionCount === 1 && s.activeOption === 'en', {
        timeout: 1500,
        label: 'search "english" again',
      });
      await popup.keyboard.press('Enter');
      await waitForPopup(
        popup,
        (s) =>
          !s.overlayVisible &&
          !s.pickerBusy &&
          s.langLabel === 'English' &&
          s.firstText === englishFirstText,
        { timeout: 25000, label: 'English restored again' },
      );
      assertNoPageErrors(popup);
    });

    await step('timestamp chips: clicking seeks the YouTube video, keyboard roving works', async () => {
      const paused = await yt.evaluate(() => {
        const video = document.querySelector('video');
        video.pause();
        return video.paused;
      });
      assert.equal(paused, true, 'video paused before seeking');

      const chip = await popup.evaluate(() => {
        const target = Array.from(document.querySelectorAll('#transcript-list .ts')).find(
          (el) => Number(el.dataset.t) >= 120,
        );
        target.scrollIntoView({ block: 'center' });
        const box = target.getBoundingClientRect();
        return {
          x: box.left + box.width / 2,
          y: box.top + box.height / 2,
          seconds: Number(target.dataset.t),
          label: target.textContent,
        };
      });
      assert.ok(chip.seconds >= 120);
      assert.ok(chip.y > 165 && chip.y < 507, 'chip is visible after scrolling into view');
      await sleep(150);
      await popup.mouse.click(chip.x, chip.y);

      const jumped = await waitForPopup(
        popup,
        (s) => s.toastVisible && s.toastText === `Jumped to ${chip.label}`,
        { timeout: 3000, label: 'seek toast' },
      );
      assert.equal(jumped.toastError, false);
      const position = await yt.evaluate(() => {
        const video = document.querySelector('video');
        return { current: video.currentTime, paused: video.paused };
      });
      assert.ok(
        Math.abs(position.current - chip.seconds) < 2,
        `expected video near ${chip.seconds}s, got ${position.current}s`,
      );
      assert.equal(position.paused, true, 'seeking does not start playback');

      await popup.evaluate(() => document.querySelector('#transcript-list .ts').focus());
      await popup.keyboard.press('ArrowDown');
      let focus = await popup.evaluate(() => {
        const chips = Array.from(document.querySelectorAll('#transcript-list .ts'));
        return {
          index: chips.indexOf(document.activeElement),
          tabIndexes: chips.slice(0, 3).map((el) => el.tabIndex),
        };
      });
      assert.equal(focus.index, 1);
      assert.deepEqual(focus.tabIndexes, [-1, 0, -1]);

      await popup.keyboard.press('End');
      focus = await popup.evaluate(() => {
        const chips = Array.from(document.querySelectorAll('#transcript-list .ts'));
        return {
          index: chips.indexOf(document.activeElement),
          count: chips.length,
          lastTabIndex: chips[chips.length - 1].tabIndex,
        };
      });
      assert.equal(focus.index, focus.count - 1);
      assert.equal(focus.lastTabIndex, 0);

      await popup.keyboard.press('Home');
      focus = await popup.evaluate(() => {
        const chips = Array.from(document.querySelectorAll('#transcript-list .ts'));
        return {
          index: chips.indexOf(document.activeElement),
          firstTabIndex: chips[0].tabIndex,
        };
      });
      assert.equal(focus.index, 0);
      assert.equal(focus.firstTabIndex, 0);
      await popup.evaluate(() => {
        document.getElementById('transcript-scroll').scrollTop = 0;
      });
      await waitForPopup(popup, (s) => !s.toastVisible, {
        timeout: 3000,
        label: 'seek toast clears',
      });
    });

    await step('dark mode: prefers-color-scheme dark swaps to dark surfaces', async () => {
      await popup.close();
      popup = await openHarnessPage(browser, worker, extId, { dark: true });
      const dark = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'dark ready',
      });
      assert.equal(dark.bodyBg, 'rgb(13, 14, 18)');
      assert.equal(dark.langLabel, 'English');
      assert.equal(dark.title, VIDEO_TITLE);
      await waitForPopup(popup, (s) => s.thumbLoaded && s.thumbNaturalWidth > 0, {
        timeout: 8000,
        label: 'dark thumbnail',
      });
      await sleep(350);
      await shot(popup, '09-ready-dark');
      await popup.click('#lang-button');
      await waitForPopup(popup, (s) => s.langMenuOpen, { timeout: 2000, label: 'dark menu' });
      await sleep(260);
      await shot(popup, '10-menu-dark');
      await popup.close();
    });

    await step('error state: HTTP 500 explains the failure and "Try again" recovers', async () => {
      mock.handler = async () => ({ status: 500, body: '{}' });
      popup = await openHarnessPage(browser, worker, extId);
      const error = await waitForPopup(popup, (s) => s.status === 'error', {
        timeout: 15000,
        label: 'HTTP 500 state',
      });
      assert.equal(error.stateTitle, 'YouTube is having trouble');
      assert.equal(
        error.stateDesc,
        'The transcript service returned an error (HTTP 500). Try again in a moment.',
      );
      assert.equal(error.stateError, true);
      assert.equal(error.stateRetryHidden, false);
      assert.equal(error.footerHidden, true, 'copy footer is hidden without a transcript');
      assert.equal(error.segCount, 0);
      assert.equal(error.overlayVisible, false);
      assert.equal(error.title, VIDEO_TITLE, 'video metadata still shows');
      assert.equal(error.duration, VIDEO_DURATION);
      assert.ok(error.rects.statePanel.top >= error.rects.transcriptCard.top);
      assert.ok(error.rects.statePanel.bottom <= error.rects.transcriptCard.bottom + 1);
      assert.ok(error.rects.stateBtn.bottom <= 600 && error.rects.stateBtn.top >= 0);
      await sleep(200);
      await shot(popup, '11-error-light');

      mock.handler = null;
      await popup.click('#state-btn');
      const recovered = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'retry recovers',
      });
      assert.equal(recovered.langLabel, 'English');
      assert.equal(recovered.segCount, ready.segCount);
      assert.equal(
        await popup.evaluate(() => document.getElementById('state-panel').hidden),
        true,
        'state panel is hidden once the transcript recovers',
      );
      assertNoPageErrors(popup);
      await popup.close();
    });

    await step('no-transcript state: empty 200 response explains missing captions', async () => {
      mock.handler = async () => ({ status: 200, body: '{}' });
      popup = await openHarnessPage(browser, worker, extId);
      const none = await waitForPopup(popup, (s) => s.status === 'no-transcript', {
        timeout: 15000,
        label: 'no-transcript state',
      });
      assert.equal(none.stateTitle, 'No transcript for this video');
      assert.equal(
        none.stateDesc,
        "This video doesn't have captions — neither creator-provided nor auto-generated.",
      );
      assert.equal(none.stateError, false);
      assert.equal(none.stateRetryHidden, false);
      assert.equal(none.footerHidden, true);
      assert.equal(none.title, VIDEO_TITLE);
      await sleep(200);
      await shot(popup, '12-no-transcript-light');
      await popup.close();
    });

    await step('error state: network failure maps to a connection problem message', async () => {
      mock.handler = async () => 'abort';
      popup = await openHarnessPage(browser, worker, extId);
      const error = await waitForPopup(popup, (s) => s.status === 'error', {
        timeout: 15000,
        label: 'network error state',
      });
      assert.equal(error.stateTitle, 'Connection problem');
      assert.equal(
        error.stateDesc,
        "ClipScript couldn't reach YouTube. Check your connection and try again.",
      );
      assert.equal(error.stateError, true);
      assert.equal(error.stateRetryHidden, false);
      await popup.close();
    });

    await step('resilience: HTTP 400 on one language falls through to the next candidate', async () => {
      let failedOnce = false;
      mock.hits.length = 0;
      mock.handler = async () => {
        if (!failedOnce) {
          failedOnce = true;
          return { status: 400, body: '{}' };
        }
        return 'continue';
      };
      popup = await openHarnessPage(browser, worker, extId);
      const fallback = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'fallback ready',
      });
      assert.equal(fallback.langLabel, 'Arabic');
      assert.ok(fallback.segCount > 20);
      assert.equal(fallback.timestamps, true);
      const initialRequests = mock.hits.filter((h) => h.panelId);
      assert.ok(initialRequests.length >= 2, 'expected at least two language attempts');
      assert.equal(initialRequests[0].hl, 'en');
      assert.equal(initialRequests[1].hl, 'ar');
      await popup.close();
      mock.handler = null;
      await yt.setRequestInterception(false);
    });

    await step('single track: ASR-only video shows a static "English · Auto" pill', async () => {
      await gotoVideo(yt, SINGLE_VIDEO);
      popup = await openHarnessPage(browser, worker, extId);
      const single = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'single-track ready',
      });
      assert.equal(single.title, SINGLE_TITLE);
      assert.equal(single.channel, SINGLE_CHANNEL);
      assert.equal(single.duration, SINGLE_DURATION);
      assert.equal(single.langLabel, 'English · Auto');
      assert.equal(single.pickerHidden, false);
      assert.equal(single.pickerStatic, true);
      assert.equal(single.langDisabled, true);
      assert.equal(single.langTabIndex, -1);
      assert.ok(single.segCount > 20);
      assert.equal(single.tsCount, single.segCount);
      assert.match(single.stats, /^[\d,]+ words/);
      const style = await popup.evaluate(() => {
        const button = document.getElementById('lang-button');
        const chevron = button.querySelector('.chevron');
        return {
          pointerEvents: getComputedStyle(button).pointerEvents,
          chevronDisplay: getComputedStyle(chevron).display,
        };
      });
      assert.equal(style.pointerEvents, 'none');
      assert.equal(style.chevronDisplay, 'none');
      // Even a synthetic click cannot open a menu on a single-track video.
      await popup.evaluate(() => document.getElementById('lang-button').click());
      await sleep(200);
      const afterClick = await readPopup(popup);
      assert.equal(afterClick.langMenuOpen, false);
      assert.equal(afterClick.optionCount, 0);
      await waitForPopup(popup, (s) => s.thumbLoaded || s.thumbFailed, {
        timeout: 8000,
        label: 'single thumbnail',
      });
      await sleep(300);
      await shot(popup, '13-single-track-light');
      assertNoPageErrors(popup);
      await popup.close();
    });

    await step('empty: a YouTube page that is not a video explains what to open', async () => {
      await yt.goto('https://www.youtube.com/?hl=en', {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      });
      await sleep(800);
      popup = await openHarnessPage(browser, worker, extId);
      const empty = await waitForPopup(popup, (s) => s.status === 'empty', {
        timeout: 5000,
        label: 'YouTube non-video empty state',
      });
      assert.equal(empty.emptyTitle, 'No video on this page');
      assert.match(empty.emptyDesc, /isn't a video/);
      assert.equal(empty.footerHidden, true);
      assert.ok(empty.rects.emptyArt.top >= 0 && empty.rects.steps.top > empty.rects.emptyArt.bottom);
      assert.ok(empty.rects.steps.bottom <= 600, 'steps fit in viewport');
      assert.ok(empty.rects.emptyNote.bottom <= 600, 'privacy note fits in viewport');
      await sleep(200);
      await shot(popup, '14-empty-yt-light');
      assertNoPageErrors(popup);
      await popup.close();
    });

    await step('empty: non-YouTube tab shows the intro, three steps and privacy note', async () => {
      await yt.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      popup = await openHarnessPage(browser, worker, extId);
      const empty = await waitForPopup(popup, (s) => s.status === 'empty', {
        timeout: 5000,
        label: 'non-YouTube empty state',
      });
      assert.equal(empty.emptyTitle, 'Open a YouTube video to start');
      assert.equal(
        empty.emptyDesc,
        "ClipScript grabs the transcript of the video you're watching — with the title and link included — ready for ChatGPT.",
      );
      const steps = await popup.evaluate(() =>
        Array.from(document.querySelectorAll('.steps li')).map((li) => li.textContent.trim()),
      );
      assert.deepEqual(steps, [
        '1Open any YouTube video',
        '2Click the ClipScript icon',
        '3Copy with context and paste into ChatGPT',
      ]);
      const note = await popup.evaluate(() => document.querySelector('.empty-note').textContent.trim());
      assert.equal(note, 'Private by design — nothing leaves your browser.');
      assert.equal(empty.docScrollWidth, 400);
      assert.ok(empty.rects.emptyArt.top >= 0, 'art inside viewport');
      assert.ok(empty.rects.steps.bottom <= 600, 'steps fit in viewport');
      assert.ok(empty.rects.emptyNote.bottom <= 600, 'privacy note fits in viewport');
      await sleep(220);
      await shot(popup, '15-empty-light');
      assertNoPageErrors(popup);
      await popup.close();
    });

    void clipboardGrant;
  } catch (error) {
    if (popup) await shot(popup, 'failure-harness').catch(() => {});
    throw error;
  } finally {
    await browser.close().catch(() => {});
    cleanupWork(work);
  }
}

// ── Suite 2: real toolbar popup via raw CDP ─────────────────────────────────

async function runRealPopupSuite() {
  const work = makeWorkDir('clipscript-e2e-popup-');
  const { ext, extId } = prepareExtension(work);
  const browser = await launchBrowser({ ext, workDir: work });
  let popup = null;
  let baselineSegCount = 0;

  try {
    const worker = await waitForWorker(browser);
    const browserCdp = await browser.target().createCDPSession();
    const clipboardGrant = await grantClipboard(browser, extId);

    const yt = await browser.newPage();
    await gotoVideo(yt, VIDEO);
    await yt.bringToFront();
    let contextClipboard = '';

    await step('real popup: opens via chrome.action.openPopup() and loads the transcript', async () => {
      popup = await openRealPopup({ browserCdp, worker, extId });
      const ready = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'real popup ready',
      });
      assert.equal(ready.viewport[0], 400, 'real popup is 400px wide');
      assert.equal(ready.title, VIDEO_TITLE);
      assert.equal(ready.channel, VIDEO_CHANNEL);
      assert.equal(ready.duration, VIDEO_DURATION);
      assert.equal(ready.langLabel, 'English');
      assert.equal(ready.pickerStatic, false);
      assert.ok(ready.segCount > 60);
      assert.equal(ready.tsCount, ready.segCount);
      assert.match(ready.stats, /^[\d,]+ words · ~\d+ min read$/);
      assert.equal(ready.copyContextLabel, 'Copy with context');
      assert.equal(ready.copyPlainLabel, 'Copy transcript');
      assert.equal(ready.footerHidden, false);
      assert.equal(ready.toastVisible, false);
      baselineSegCount = ready.segCount;
    });

    await step('real popup: "Copy with context" reaches the clipboard with the right payload', async () => {
      await popup.send('Page.bringToFront');
      await popup.click('#copy-context');
      const copied = await waitForPopup(popup, (s) => s.copyContextCopied && s.toastVisible, {
        timeout: 3000,
        label: 'real copied state',
      });
      assert.equal(copied.copyContextLabel, 'Copied!');
      assert.equal(copied.toastText, 'Copied with title & link — ready to paste');
      contextClipboard = await readClipboard(popup);
      const header = contextClipboard.split('\n').slice(0, 5).join('\n');
      assert.equal(
        header,
        `Video: ${VIDEO_TITLE}\nChannel: ${VIDEO_CHANNEL}\nURL: https://www.youtube.com/watch?v=${VIDEO}\n\nTranscript:`,
      );
      const body = contextClipboard.split('\n\nTranscript:\n')[1];
      assert.ok(body && body.length > 3000);
      assert.match(body, /^\[\d+:\d\d\] \S/);
      assert.equal(/\n\[\d+:\d\d:\d\d\] /.test(`\n${body}`), false);

      await waitForPopup(popup, (s) => !s.copyContextCopied && !s.toastVisible, {
        timeout: 5000,
        label: 'real copied state reverts',
      });
      assertNoPageErrors(popup);
    });

    await step('real popup: "Copy transcript" copies only the transcript body', async () => {
      await popup.click('#copy-plain');
      const copied = await waitForPopup(popup, (s) => s.copyPlainCopied && s.toastVisible, {
        timeout: 3000,
        label: 'real plain copied state',
      });
      assert.equal(copied.copyPlainLabel, 'Copied!');
      assert.equal(copied.toastText, 'Transcript copied');
      const plain = await readClipboard(popup);
      assert.equal(plain, contextClipboard.split('\n\nTranscript:\n')[1]);
      assert.equal(plain.includes('Video:'), false);
    });

    await step('real popup: timestamp preference persists across reopening the popup', async () => {
      await popup.click('#ts-toggle');
      const off = await waitForPopup(popup, (s) => s.timestamps === false && s.tsCount === 0, {
        timeout: 2000,
        label: 'real timestamps off',
      });
      assert.equal(off.copyPlainCopied, false);
      await sleep(120);
      assert.deepEqual(
        await popup.evaluate('chrome.storage.local.get({ timestamps: true })'),
        { timestamps: false },
      );

      await closeRealPopup(browserCdp, popup);
      popup = await openRealPopup({ browserCdp, worker, extId });
      const reopened = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'real popup reopened',
      });
      assert.equal(reopened.timestamps, false, 'preference survived the reopen');
      assert.equal(reopened.tsCount, 0);
      assert.equal(reopened.langLabel, 'English');
      assert.equal(reopened.copyContextLabel, 'Copy with context');

      await popup.click('#ts-toggle');
      const on = await waitForPopup(popup, (s) => s.timestamps === true && s.tsCount === s.segCount, {
        timeout: 2000,
        label: 'real timestamps back on',
      });
      assert.ok(on.tsCount > 60);
      await sleep(120);
      assert.deepEqual(
        await popup.evaluate('chrome.storage.local.get({ timestamps: true })'),
        { timestamps: true },
      );
    });

    await step('real popup: search + Enter switches to French, then back to English', async () => {
      await popup.click('#lang-button');
      const menu = await waitForPopup(popup, (s) => s.langMenuOpen && s.focusedId === 'lang-search', {
        timeout: 2000,
        label: 'real menu open',
      });
      assert.equal(menu.optionCount, VIDEO_TRACKS);
      assert.equal(menu.selectedOption, 'en');

      await popup.insertText('french');
      const filtered = await waitForPopup(popup, (s) => s.optionCount === 1 && s.activeOption === 'fr', {
        timeout: 2000,
        label: 'real search french',
      });
      assert.equal(filtered.searchValue, 'french');
      await popup.pressKey('Enter', 'Enter', 13);

      const fr = await waitForPopup(
        popup,
        (s) => !s.overlayVisible && !s.pickerBusy && s.langLabel === 'French' && s.segCount > 20,
        { timeout: 25000, label: 'real French transcript' },
      );
      assert.notEqual(fr.firstText, contextClipboard.split('\n\nTranscript:\n')[1].slice(0, fr.firstText.length));
      assert.equal(fr.focusedId, 'lang-button');

      await popup.click('#lang-button');
      await waitForPopup(popup, (s) => s.langMenuOpen && s.focusedId === 'lang-search', {
        timeout: 2000,
        label: 'real menu open again',
      });
      await popup.insertText('english');
      await waitForPopup(popup, (s) => s.optionCount === 1 && s.activeOption === 'en', {
        timeout: 2000,
        label: 'real search english',
      });
      await popup.pressKey('Enter', 'Enter', 13);
      const en = await waitForPopup(
        popup,
        (s) =>
          !s.overlayVisible &&
          !s.pickerBusy &&
          s.langLabel === 'English' &&
          s.segCount === baselineSegCount,
        { timeout: 25000, label: 'real English restored' },
      );
      assert.equal(en.copyContextLabel, 'Copy with context');
      assertNoPageErrors(popup);
    });

    await step('real popup: closing and reopening starts from a clean state', async () => {
      await closeRealPopup(browserCdp, popup);
      popup = null;
      popup = await openRealPopup({ browserCdp, worker, extId });
      const fresh = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'real popup fresh open',
      });
      assert.equal(fresh.langLabel, 'English');
      assert.equal(fresh.timestamps, true);
      assert.equal(fresh.copyContextLabel, 'Copy with context');
      assert.equal(fresh.copyPlainLabel, 'Copy transcript');
      assert.equal(fresh.toastVisible, false);
      assertNoPageErrors(popup);
    });

    await step('real popup: ASR-only video shows a static "English · Auto" pill', async () => {
      await closeRealPopup(browserCdp, popup);
      popup = null;
      await gotoVideo(yt, SINGLE_VIDEO);
      await yt.bringToFront();
      await sleep(300);
      popup = await openRealPopup({ browserCdp, worker, extId });
      const single = await waitForPopup(popup, (s) => s.status === 'ready', {
        timeout: 40000,
        label: 'real single-track ready',
      });
      assert.equal(single.title, SINGLE_TITLE);
      assert.equal(single.channel, SINGLE_CHANNEL);
      assert.equal(single.duration, SINGLE_DURATION);
      assert.equal(single.langLabel, 'English · Auto');
      assert.equal(single.pickerStatic, true);
      assert.equal(single.langDisabled, true);
      assert.equal(single.langTabIndex, -1);
      assert.ok(single.segCount > 20);
      assert.equal(single.tsCount, single.segCount);
      await popup.click('#lang-button'); // disabled: must be a no-op
      await sleep(200);
      assert.equal((await readPopup(popup)).langMenuOpen, false);
      assertNoPageErrors(popup);
      await closeRealPopup(browserCdp, popup);
      popup = null;
    });

    void clipboardGrant;
    await browserCdp.detach().catch(() => {});
  } catch (error) {
    if (popup) {
      try {
        const { data } = await popup.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(
          path.join(TMP_ROOT, 'e2e-failure-real-popup.png'),
          Buffer.from(data, 'base64'),
        );
      } catch {
        /* popup may already be closed */
      }
    }
    throw error;
  } finally {
    await browser.close().catch(() => {});
    cleanupWork(work);
  }
}

// ── Runner ──────────────────────────────────────────────────────────────────

const only = (process.env.E2E_ONLY || '').toLowerCase();
const suites = [
  { id: 'tab', name: 'tab harness — popup.html at 400x600 with real input', run: runHarnessSuite },
  { id: 'real', name: 'real popup — chrome.action.openPopup() via raw CDP', run: runRealPopupSuite },
].filter((suite) => !only || suite.id === only);

console.log(`ClipScript e2e — ${findChrome()}`);
const startedAll = Date.now();
let failedSuites = 0;

for (const suite of suites) {
  console.log(`\n▸ ${suite.name}`);
  try {
    await suite.run();
  } catch (error) {
    failedSuites += 1;
    console.log(`  ⚠ suite stopped: ${String((error && error.message) || error).split('\n').slice(0, 8).join('\n    ')}`);
    if (process.env.E2E_DEBUG && error && error.stack) console.log(error.stack);
  }
}

const passed = results.filter((result) => result.ok).length;
const failed = results.filter((result) => !result.ok).length;
console.log(
  `\n${failed === 0 && failedSuites === 0 ? '✓' : '✗'} e2e: ${passed} passed, ${failed} failed` +
    ` in ${((Date.now() - startedAll) / 1000).toFixed(1)}s`,
);
if (failed > 0 || failedSuites > 0) process.exitCode = 1;
