// Shared helpers for the end-to-end tests and screenshot script.
//
// The real extension is copied into a temporary directory (never modified in
// place) with two test-only tweaks:
//   - host_permissions for youtube.com, so the popup can read the tab URL and
//     inject scripts without a real toolbar click (activeTab).
//   - a tiny service worker, so tests can call chrome.action.openPopup().
//
// Real popup runs use Chrome's actual action popup through raw CDP
// (puppeteer's Target.page() does not attach to popup targets).
// Interaction tests open popup.html in a normal 400x600 tab instead, selecting
// the YouTube tab rather than the active tab.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TMP_ROOT =
  process.env.CLIPSCRIPT_TMP || path.join(fs.realpathSync(os.tmpdir()), 'opencode');
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SOURCE_ENTRIES = ['manifest.json', 'popup.html', 'popup.css', 'popup.js', 'src', 'icons', 'fonts'];

// ── Chrome for Testing ──────────────────────────────────────────────────────

export function findChrome() {
  const explicit = process.env.CHROME_PATH;
  if (explicit) {
    if (fs.existsSync(explicit)) return explicit;
    throw new Error(`CHROME_PATH does not exist: ${explicit}`);
  }

  const caches = [
    path.join(TMP_ROOT, 'cft', 'chrome'),
    path.join(os.homedir(), 'Library', 'Caches', 'puppeteer', 'chrome'),
    path.join(os.homedir(), '.cache', 'puppeteer', 'chrome'),
  ];
  const relativeBinaries = [
    'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
  ];

  for (const cache of caches) {
    if (!fs.existsSync(cache)) continue;
    for (const build of fs.readdirSync(cache).sort().reverse()) {
      const buildDir = path.join(cache, build);
      let platforms = [];
      try {
        platforms = fs.readdirSync(buildDir).sort().reverse();
      } catch {
        continue;
      }
      for (const platform of platforms) {
        for (const rel of relativeBinaries) {
          const binary = path.join(buildDir, platform, rel);
          if (fs.existsSync(binary)) return binary;
        }
      }
    }
  }

  // The stock Chrome app on macOS no longer loads unpacked extensions in
  // headless mode, so it is only a last resort (still usable with a display).
  const system = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((candidate) => fs.existsSync(candidate));
  if (system) return system;

  throw new Error(
    'No Chrome for Testing binary found.\n' +
      `Install one with: npx browsers install chrome@stable --path "${path.join(TMP_ROOT, 'cft')}"\n` +
      'or set CHROME_PATH to a Chrome for Testing executable.',
  );
}

// ── Temporary extension copy ────────────────────────────────────────────────

export function makeWorkDir(prefix = 'clipscript-e2e-') {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

export function prepareExtension(workDir, { harness = false } = {}) {
  const ext = path.join(workDir, 'ext');
  fs.mkdirSync(ext, { recursive: true });
  for (const entry of SOURCE_ENTRIES) {
    fs.cpSync(path.join(ROOT, entry), path.join(ext, entry), { recursive: true });
  }

  const manifestPath = path.join(ext, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = ['https://www.youtube.com/*'];
  manifest.background = { service_worker: 'test-sw.js' };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(ext, 'test-sw.js'), "self.addEventListener('install', () => {});\n");

  if (harness) {
    // In a normal tab the active tab is the popup itself, so target the tab on
    // youtube.com instead. Everything else is the unmodified popup code.
    const popupPath = path.join(ext, 'popup.js');
    const source = fs.readFileSync(popupPath, 'utf8');
    const needle = 'const tabs = await chrome.tabs.query({ active: true, currentWindow: true });';
    const replacement =
      "const tabs = (await chrome.tabs.query({})).filter((tab) => /^https:\\/\\/www\\.youtube\\.com\\//.test(tab.url || ''));";
    if (!source.includes(needle)) throw new Error('harness patch target not found in popup.js');
    fs.writeFileSync(popupPath, source.replace(needle, replacement));
  }

  // Chrome derives unpacked extension IDs from the canonical path, so resolve
  // symlinks (e.g. /var -> /private/var on macOS) before hashing.
  const extId = crypto
    .createHash('sha256')
    .update(fs.realpathSync(ext))
    .digest('hex')
    .slice(0, 32)
    .split('')
    .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
    .join('');
  return { ext, extId };
}

export async function launchBrowser({ ext, workDir, profile = 'profile' }) {
  return puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    userDataDir: path.join(workDir, profile),
    args: [
      `--disable-extensions-except=${ext}`,
      `--load-extension=${ext}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,1000',
      '--lang=en-US',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
    defaultViewport: null,
  });
}

export async function waitForWorker(browser) {
  const target = await browser.waitForTarget(
    (t) => t.type() === 'service_worker' && t.url().includes('test-sw.js'),
    { timeout: 15000 },
  );
  return target.worker();
}

// ── YouTube pages ───────────────────────────────────────────────────────────

export async function gotoVideo(page, videoId) {
  const response = await page.goto(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  if (!response || !response.ok()) {
    throw new Error(`YouTube ${videoId} returned HTTP ${response ? response.status() : 'none'}`);
  }
  await page.waitForFunction(() => !!document.querySelector('#movie_player') && !!window.ytcfg, {
    timeout: 30000,
  });
  // The live player usually has the response immediately; if not, the popup
  // falls back to the server-rendered page, so this is best-effort.
  await page
    .waitForFunction(
      () => {
        try {
          const player = document.querySelector('#movie_player');
          const response = player.getPlayerResponse();
          return !!(response && response.videoDetails && response.videoDetails.videoId);
        } catch {
          return false;
        }
      },
      { timeout: 15000 },
    )
    .catch(() => {});
  await sleep(600);
}

// ── Request mocking for /youtubei/v1/get_panel ──────────────────────────────

export async function interceptPanelRequests(page) {
  await page.setRequestInterception(true);
  const controller = {
    handler: null, // (info, request) => Promise<'continue' | 'abort' | {status, body}> | ...
    hits: [],
    reset() {
      this.handler = null;
      this.hits.length = 0;
    },
  };

  page.on('request', (request) => {
    if (!request.url().includes('/youtubei/v1/get_panel')) {
      request.continue().catch(() => {});
      return;
    }
    let payload = null;
    try {
      payload = JSON.parse(request.postData() || '{}');
    } catch {
      /* ignore */
    }
    const info = {
      hl: payload && payload.context && payload.context.client ? payload.context.client.hl : null,
      panelId: payload ? payload.panelId || null : null,
      params: payload ? payload.params || null : null,
      continuation: !!(payload && payload.continuation),
    };
    controller.hits.push(info);

    Promise.resolve()
      .then(() => (controller.handler ? controller.handler(info, request) : 'continue'))
      .then((action) => {
        if (!action || action === 'continue') return request.continue();
        if (action === 'abort') return request.abort('failed');
        return request.respond({
          status: action.status || 200,
          contentType: 'application/json',
          body: action.body != null ? action.body : '{}',
        });
      })
      .catch(() => {
        /* request already handled or page closed */
      });
  });

  return controller;
}

// ── Popup state snapshot ────────────────────────────────────────────────────

export function readPopupInPage() {
  const $ = (id) => document.getElementById(id);
  const visible = (el) => !!el && !el.hidden;
  const statePanel = $('state-panel');
  const status = visible($('view-loading'))
    ? 'loading'
    : visible($('view-empty'))
      ? 'empty'
      : visible(statePanel)
        ? statePanel.classList.contains('is-error')
          ? 'error'
          : 'no-transcript'
        : visible($('view-main')) && visible($('footer'))
          ? 'ready'
          : 'unknown';

  const options = Array.from(document.querySelectorAll('.lang-option'));
  const optionWith = (test) => {
    const option = options.find(test);
    return option ? option.dataset.code : null;
  };
  const segTexts = Array.from(document.querySelectorAll('#transcript-list .seg-text'));
  const firstTs = document.querySelector('#transcript-list .ts');
  const rect = (selector) => {
    const element = document.querySelector(selector);
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return {
      top: Math.round(box.top),
      bottom: Math.round(box.bottom),
      left: Math.round(box.left),
      right: Math.round(box.right),
      width: Math.round(box.width),
      height: Math.round(box.height),
    };
  };

  return {
    status,
    viewport: [innerWidth, innerHeight],
    title: $('video-title').textContent,
    channel: $('video-channel').textContent,
    duration: $('video-duration').textContent,
    thumbLoaded: $('thumb-wrap').classList.contains('is-loaded'),
    thumbFailed: $('thumb-wrap').classList.contains('is-failed'),
    thumbNaturalWidth: $('thumb').naturalWidth || 0,
    langLabel: $('lang-label').textContent,
    pickerHidden: $('lang-picker').hidden,
    pickerStatic: $('lang-picker').classList.contains('is-static'),
    pickerBusy: $('lang-picker').classList.contains('is-busy'),
    langDisabled: $('lang-button').disabled,
    langTabIndex: $('lang-button').tabIndex,
    langExpanded: $('lang-button').getAttribute('aria-expanded'),
    langMenuOpen: visible($('lang-menu')),
    searchHidden: $('lang-search-wrap').hidden,
    searchValue: $('lang-search').value,
    focusedId: document.activeElement && document.activeElement.id ? document.activeElement.id : '',
    optionCount: options.length,
    optionCodes: options.map((option) => option.dataset.code),
    optionLabels: options.map((option) => option.querySelector('.lang-option-label').textContent),
    selectedOption: optionWith((option) => option.getAttribute('aria-selected') === 'true'),
    activeOption: optionWith((option) => option.classList.contains('is-active')),
    activeDescendant:
      $('lang-search').getAttribute('aria-activedescendant') ||
      $('lang-list').getAttribute('aria-activedescendant') ||
      '',
    langEmptyShown: visible($('lang-empty')),
    timestamps: $('ts-toggle').getAttribute('aria-checked') === 'true',
    segCount: document.querySelectorAll('#transcript-list .seg').length,
    tsCount: document.querySelectorAll('#transcript-list .ts').length,
    firstTs: firstTs ? firstTs.textContent : '',
    firstText: segTexts.length ? segTexts[0].textContent : '',
    lastText: segTexts.length ? segTexts[segTexts.length - 1].textContent : '',
    noTs: $('transcript-list').classList.contains('no-ts'),
    stats: $('stats').textContent,
    stateTitle: $('state-title').textContent,
    stateDesc: $('state-desc').textContent,
    stateError: statePanel.classList.contains('is-error'),
    stateRetryHidden: $('state-btn').hidden,
    overlayVisible: !$('transcript-overlay').hidden,
    overlayText: $('transcript-overlay-text').textContent,
    scrollInert: $('transcript-scroll').inert,
    footerHidden: $('footer').hidden,
    copyContextLabel: $('copy-context-label').textContent,
    copyContextCopied: $('copy-context').classList.contains('is-copied'),
    copyContextDisabled: $('copy-context').disabled,
    copyPlainLabel: $('copy-plain-label').textContent,
    copyPlainCopied: $('copy-plain').classList.contains('is-copied'),
    copyPlainDisabled: $('copy-plain').disabled,
    toastText: $('toast').textContent,
    toastVisible: $('toast').classList.contains('is-visible'),
    toastError: $('toast').classList.contains('is-error'),
    emptyTitle: $('empty-title').textContent,
    emptyDesc: $('empty-desc').textContent,
    scrollTop: $('transcript-scroll').scrollTop,
    scrollHeight: $('transcript-scroll').scrollHeight,
    clientHeight: $('transcript-scroll').clientHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    docScrollHeight: document.documentElement.scrollHeight,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    rects: {
      app: rect('#app'),
      topbar: rect('.topbar'),
      loadingFooter: rect('#view-loading .footer'),
      videoCard: rect('#view-main .video-card'),
      toolbar: rect('#toolbar'),
      langButton: rect('#lang-button'),
      langMenu: rect('#lang-menu'),
      langList: rect('#lang-list'),
      transcriptCard: rect('#transcript-card'),
      statePanel: rect('#state-panel'),
      stateBtn: rect('#state-btn'),
      footer: rect('#footer'),
      stats: rect('#stats'),
      copyContext: rect('#copy-context'),
      copyPlain: rect('#copy-plain'),
      toast: rect('#toast'),
      steps: rect('.steps'),
      emptyNote: rect('.empty-note'),
      emptyArt: rect('.empty-art'),
    },
  };
}

export function compact(snapshot) {
  if (!snapshot) return snapshot;
  return {
    status: snapshot.status,
    viewport: snapshot.viewport,
    title: snapshot.title,
    langLabel: snapshot.langLabel,
    langMenuOpen: snapshot.langMenuOpen,
    focusedId: snapshot.focusedId,
    optionCount: snapshot.optionCount,
    selectedOption: snapshot.selectedOption,
    activeOption: snapshot.activeOption,
    timestamps: snapshot.timestamps,
    segCount: snapshot.segCount,
    tsCount: snapshot.tsCount,
    stats: snapshot.stats,
    stateTitle: snapshot.stateTitle,
    overlayVisible: snapshot.overlayVisible,
    overlayText: snapshot.overlayText,
    toastText: snapshot.toastText,
    toastVisible: snapshot.toastVisible,
    copyContextLabel: snapshot.copyContextLabel,
    copyContextCopied: snapshot.copyContextCopied,
    footer: snapshot.rects && snapshot.rects.footer,
    langMenu: snapshot.rects && snapshot.rects.langMenu,
    emptyTitle: snapshot.emptyTitle,
  };
}

export async function readPopup(target) {
  return target.evaluate(`(${readPopupInPage})()`);
}

export async function waitForPopup(
  target,
  predicate,
  { timeout = 30000, interval = 80, label = 'popup state' } = {},
) {
  const started = Date.now();
  let last = null;
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      last = await readPopup(target);
      lastError = null;
    } catch (error) {
      lastError = error;
      last = null;
    }
    if (last && predicate(last)) return last;
    await sleep(interval);
  }
  const detail = last ? JSON.stringify(compact(last)) : String(lastError);
  throw new Error(`Timed out after ${timeout}ms waiting for ${label}. Last: ${detail}`);
}

// ── Raw CDP session for the real action popup ───────────────────────────────

export class RawSession {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.onMessage = (event) => {
      if (event.sessionId !== this.sessionId) return;
      let message;
      try {
        message = JSON.parse(event.message);
      } catch {
        return;
      }
      if (!message.id) {
        if (message.method === 'Runtime.exceptionThrown') {
          const details = message.params && message.params.exceptionDetails;
          const text =
            (details && details.exception && details.exception.description) ||
            (details && details.text) ||
            'unknown exception';
          this.exceptions.push(text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          this.consoleErrors.push(
            (message.params.args || [])
              .map((arg) => arg.value ?? arg.description ?? '')
              .join(' ')
              .slice(0, 500),
          );
        }
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
      else pending.resolve(message.result);
    };
    cdp.on('Target.receivedMessageFromTarget', this.onMessage);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.cdp
        .send('Target.sendMessageToTarget', {
          sessionId: this.sessionId,
          message: JSON.stringify({ id, method, params }),
        })
        .catch((error) => {
          this.pending.delete(id);
          reject(error);
        });
    });
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (response.exceptionDetails) {
      const details = response.exceptionDetails;
      throw new Error(
        `popup evaluate failed: ${
          (details.exception && details.exception.description) || details.text || 'exception'
        }`.slice(0, 800),
      );
    }
    return response.result ? response.result.value : undefined;
  }

  async click(selector) {
    const clicked = await this.evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return false;
      element.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`real popup: no element ${selector}`);
  }

  async pressKey(key, code = key, keyCode = 0) {
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async insertText(text) {
    await this.send('Input.insertText', { text });
  }

  async screenshot(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }

  close() {
    this.cdp.off('Target.receivedMessageFromTarget', this.onMessage);
    this.cdp.send('Target.detachFromTarget', { sessionId: this.sessionId }).catch(() => {});
  }
}

export async function openRealPopup({ browserCdp, worker, extId, timeout = 15000 }) {
  const result = await worker.evaluate(async () => {
    try {
      await chrome.action.openPopup();
      return 'ok';
    } catch (error) {
      return `error: ${String(error)}`;
    }
  });
  if (result !== 'ok') throw new Error(`chrome.action.openPopup failed: ${result}`);

  const expectedUrl = `chrome-extension://${extId}/popup.html`;
  const deadline = Date.now() + timeout;
  let info = null;
  while (Date.now() < deadline) {
    const { targetInfos } = await browserCdp.send('Target.getTargets');
    info = targetInfos.find((target) => target.type === 'page' && target.url === expectedUrl);
    if (info) break;
    await sleep(60);
  }
  if (!info) throw new Error('real popup target did not appear');

  const { sessionId } = await browserCdp.send('Target.attachToTarget', {
    targetId: info.targetId,
    flatten: false,
  });
  const popup = new RawSession(browserCdp, sessionId, info.targetId);
  await popup.send('Runtime.enable');
  await popup.send('Page.enable');
  return popup;
}

export async function closeRealPopup(browserCdp, popup) {
  try {
    await browserCdp.send('Target.closeTarget', { targetId: popup.targetId });
  } catch {
    /* already closed */
  }
  popup.close();
  for (let i = 0; i < 40; i += 1) {
    const { targetInfos } = await browserCdp.send('Target.getTargets');
    if (!targetInfos.some((target) => target.targetId === popup.targetId)) break;
    await sleep(50);
  }
}

// ── Tab-based popup harness (400x600, real mouse and keyboard) ──────────────

export async function openHarnessPage(browser, worker, extId, { dark = false } = {}) {
  const expectedUrl = `chrome-extension://${extId}/popup.html`;
  // Navigations to chrome-extension:// URLs from web pages are blocked, so the
  // extension's own service worker opens the tab.
  await worker.evaluate(async (url) => {
    await chrome.tabs.create({ url, active: true });
  }, expectedUrl);
  const target = await browser.waitForTarget(
    (candidate) => candidate.type() === 'page' && candidate.url() === expectedUrl,
    { timeout: 15000 },
  );
  const page = await target.page();
  if (!page) throw new Error('harness tab did not expose a page');

  const errors = [];
  page.errors = errors;
  page.on('pageerror', (error) => errors.push(String((error && error.stack) || error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });
  await page.setViewport({ width: 400, height: 600, deviceScaleFactor: 1 });
  // Headless Chrome follows the OS appearance, which is often dark. Pin the
  // scheme so tests (and screenshots) are deterministic.
  await page.emulateMediaFeatures([
    { name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' },
  ]);
  return page;
}

// Keep the returned session referenced for as long as permissions are needed:
// detaching it resets the grant.
export async function grantClipboard(browser, extId) {
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Browser.grantPermissions', {
    origin: `chrome-extension://${extId}`,
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  });
  return cdp;
}

export async function readClipboard(target) {
  if (target instanceof RawSession) return target.evaluate('navigator.clipboard.readText()');
  return target.evaluate(() => navigator.clipboard.readText());
}

export function assertNoPageErrors(target) {
  const errors = target instanceof RawSession ? target.exceptions : target.errors;
  if (errors && errors.length) {
    throw new Error(`unexpected page errors:\n${errors.join('\n')}`);
  }
}
