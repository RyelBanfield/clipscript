// ClipScript popup controller: orchestrates page reads, transcript fetching,
// language switching, viewer rendering and one-click copying.

import {
  baseLang,
  buildContext,
  buildTranscript,
  canonicalWatchUrl,
  cleanText,
  formatClock,
  formatWordCount,
  isYouTubeUrl,
  languageLabel,
  normalizeTracks,
  parseVideoId,
  rankLanguages,
  statsFor,
  trackLabel,
} from './src/lib.js';
import {
  fetchTranscriptInPage,
  readVideoContext,
  seekVideoInPage,
} from './src/page-fns.js';

const $ = (id) => document.getElementById(id);

const el = {
  viewLoading: $('view-loading'),
  viewEmpty: $('view-empty'),
  emptyTitle: $('empty-title'),
  emptyDesc: $('empty-desc'),
  viewMain: $('view-main'),

  thumbWrap: $('thumb-wrap'),
  thumb: $('thumb'),
  videoTitle: $('video-title'),
  videoChannel: $('video-channel'),
  videoDot: $('video-dot'),
  videoDuration: $('video-duration'),

  toolbar: $('toolbar'),
  langPicker: $('lang-picker'),
  langButton: $('lang-button'),
  langLabel: $('lang-label'),
  langMenu: $('lang-menu'),
  langSearchWrap: $('lang-search-wrap'),
  langSearch: $('lang-search'),
  langList: $('lang-list'),
  langEmpty: $('lang-empty'),
  tsToggle: $('ts-toggle'),

  transcriptCard: $('transcript-card'),
  transcriptScroll: $('transcript-scroll'),
  transcriptList: $('transcript-list'),
  transcriptOverlay: $('transcript-overlay'),
  transcriptOverlayText: $('transcript-overlay-text'),
  statePanel: $('state-panel'),
  stateIcon: $('state-icon'),
  stateTitle: $('state-title'),
  stateDesc: $('state-desc'),
  stateBtn: $('state-btn'),
  stateBtnLabel: $('state-btn-label'),

  footer: $('footer'),
  stats: $('stats'),
  copyContext: $('copy-context'),
  copyContextLabel: $('copy-context-label'),
  copyPlain: $('copy-plain'),
  copyPlainLabel: $('copy-plain-label'),

  toast: $('toast'),
};

const state = {
  status: 'loading', // loading | empty | ready | no-transcript | error
  tabId: null,
  videoId: null,
  info: null,
  tracks: [],
  lang: null,
  segments: [],
  timestamps: true,
  loadingLanguage: null,
  requestSeq: 0,
  menuOpen: false,
  menuFilter: '',
  menuActive: -1,
  menuVisible: [],
  error: null,
};

let activeCopy = null; // 'context' | 'plain' | null
let copiedTimer = 0;
let toastTimer = 0;
let seekSeq = 0;

// ── Small helpers ───────────────────────────────────────────────────────────

function makeIcon(name, cls = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

function callInPage(tabId, func, args) {
  return chrome.scripting
    .executeScript({ target: { tabId }, world: 'MAIN', func, args })
    .then((results) => (results && results[0] ? results[0].result : undefined));
}

function sanitizeInfo(raw) {
  const info = raw && typeof raw === 'object' ? raw : {};
  const duration = Number(info.durationSeconds);
  return {
    title: cleanText(info.title),
    channel: cleanText(info.channel),
    durationSeconds: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    isLive: !!info.isLive,
    tracks: Array.isArray(info.tracks) ? info.tracks : [],
    defaultCaptionLanguage: info.defaultCaptionLanguage
      ? String(info.defaultCaptionLanguage)
      : null,
    playability:
      info.playability && typeof info.playability === 'object' && info.playability.status
        ? { status: String(info.playability.status) }
        : null,
  };
}

function normalizeSegments(raw) {
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item) continue;
    const text = cleanText(item.text);
    if (!text) continue;
    let start = Number(item.start);
    if (!Number.isFinite(start) || start < 0) start = 0;
    const prev = out[out.length - 1];
    if (prev && prev.start === start && prev.text === text) continue;
    out.push({ start, text });
  }
  return out;
}

function forceHours() {
  return !!(state.info && state.info.durationSeconds >= 3600);
}

function candidateLanguages(tracks, info) {
  const uiLang = (typeof navigator !== 'undefined' && navigator.language) || 'en';
  if (tracks.length) return rankLanguages(tracks, info.defaultCaptionLanguage, uiLang);
  const list = [];
  for (const code of [baseLang(uiLang) || 'en', 'en']) {
    if (code && !list.includes(code)) list.push(code);
  }
  return list;
}

// ── Failure copy ────────────────────────────────────────────────────────────

function describeFailure(rawError) {
  const e = rawError && typeof rawError === 'object' ? rawError : { error: 'BAD_RESPONSE' };
  const info = state.info || {};
  const play = info.playability && info.playability.status;

  if (e.error === 'NO_TRANSCRIPT') {
    if (play === 'LOGIN_REQUIRED') {
      return {
        kind: 'unavailable',
        icon: 'i-lock',
        title: 'This video is restricted',
        desc: "YouTube requires sign-in before it will share this video, so ClipScript can't load its transcript.",
        retry: false,
      };
    }
    if (play === 'ERROR' || play === 'UNPLAYABLE') {
      return {
        kind: 'unavailable',
        icon: 'i-alert',
        title: "This video isn't available",
        desc: "It may be private, removed, or blocked in your region — so there's no transcript to grab.",
        retry: false,
      };
    }
    if (info.isLive || play === 'LIVE_STREAM_OFFLINE') {
      return {
        kind: 'unavailable',
        icon: 'i-captions',
        title: "Live videos don't have a transcript yet",
        desc: "Once the stream ends and YouTube processes the replay, its captions will show up here.",
        retry: false,
      };
    }
    return {
      kind: 'unavailable',
      icon: 'i-captions',
      title: 'No transcript for this video',
      desc: "This video doesn't have captions — neither creator-provided nor auto-generated.",
      retry: true,
    };
  }

  if (e.error === 'HTTP') {
    if (e.status === 429) {
      return {
        kind: 'error',
        icon: 'i-alert',
        title: 'YouTube is rate-limiting requests',
        desc: 'Too many transcript requests in a row. Wait a few seconds, then try again.',
        retry: true,
      };
    }
    if (e.status === 400) {
      return {
        kind: 'error',
        icon: 'i-alert',
        title: "Couldn't load the transcript",
        desc: "YouTube didn't accept the transcript request for this video. Try again, or reload the video page.",
        retry: true,
      };
    }
    if (e.status >= 500) {
      return {
        kind: 'error',
        icon: 'i-alert',
        title: 'YouTube is having trouble',
        desc: `The transcript service returned an error (HTTP ${e.status}). Try again in a moment.`,
        retry: true,
      };
    }
    return {
      kind: 'error',
      icon: 'i-alert',
      title: "Couldn't load the transcript",
      desc: `YouTube returned an unexpected response (HTTP ${e.status}). Try again in a moment.`,
      retry: true,
    };
  }
  if (e.error === 'NETWORK') {
    return {
      kind: 'error',
      icon: 'i-alert',
      title: 'Connection problem',
      desc: "ClipScript couldn't reach YouTube. Check your connection and try again.",
      retry: true,
    };
  }
  if (e.error === 'TIMEOUT') {
    return {
      kind: 'error',
      icon: 'i-clock',
      title: 'YouTube took too long',
      desc: 'The transcript request timed out. Give it another try.',
      retry: true,
    };
  }
  if (e.error === 'NO_CONFIG') {
    return {
      kind: 'error',
      icon: 'i-alert',
      title: "Couldn't connect to YouTube",
      desc: 'The page was still loading. Wait a moment, then try again.',
      retry: true,
    };
  }
  if (e.error === 'INJECTION') {
    return {
      kind: 'error',
      icon: 'i-alert',
      title: "Couldn't reach this tab",
      desc: 'Reload the YouTube video page, then click the ClipScript icon again.',
      retry: true,
    };
  }
  return {
    kind: 'error',
    icon: 'i-alert',
    title: "Couldn't load the transcript",
    desc: 'YouTube sent back something unexpected. Try again, or reload the video page.',
    retry: true,
  };
}

// ── Loading a video ─────────────────────────────────────────────────────────

async function fetchBestTranscript(seq, tabId, videoId, candidates) {
  let last = null;
  let attempts = 0;
  for (const code of candidates) {
    if (seq !== state.requestSeq) return null;
    let res;
    try {
      res = await callInPage(tabId, fetchTranscriptInPage, [videoId, code]);
    } catch {
      return { ok: false, error: { error: 'INJECTION' } };
    }
    if (seq !== state.requestSeq) return null;
    const segments = res && res.ok ? normalizeSegments(res.segments) : [];
    if (segments.length) return { ok: true, code, segments };
    last = res && typeof res === 'object' ? res : { error: 'BAD_RESPONSE' };
    attempts += 1;
    // Only move on to the next language when YouTube rejects the code outright
    // (some rare languages return HTTP 400).
    if (!(last.error === 'HTTP' && last.status === 400)) break;
    if (attempts >= 4) break;
  }
  return { ok: false, error: last || { error: 'BAD_RESPONSE' } };
}

function resetThumbnail() {
  delete el.thumb.dataset.src;
  el.thumbWrap.classList.remove('is-loaded', 'is-failed');
  el.thumb.removeAttribute('src');
}

async function loadVideo() {
  const { tabId, videoId } = state;
  if (tabId == null || !videoId) return;
  const seq = ++state.requestSeq;

  state.status = 'loading';
  state.info = null;
  state.tracks = [];
  state.lang = null;
  state.segments = [];
  state.loadingLanguage = null;
  state.error = null;
  clearCopied();
  hideToast();
  resetThumbnail();
  render();

  let rawInfo;
  try {
    rawInfo = await callInPage(tabId, readVideoContext, [videoId]);
  } catch {
    if (seq !== state.requestSeq) return;
    state.error = describeFailure({ error: 'INJECTION' });
    state.status = 'error';
    render();
    return;
  }
  if (seq !== state.requestSeq) return;

  const info = sanitizeInfo(rawInfo);
  const tracks = normalizeTracks(info.tracks);
  state.info = info;
  state.tracks = tracks;

  let result;
  try {
    result = await fetchBestTranscript(seq, tabId, videoId, candidateLanguages(tracks, info));
  } catch {
    result = { ok: false, error: { error: 'INJECTION' } };
  }
  if (!result || seq !== state.requestSeq) return;

  if (result.ok) {
    state.lang = result.code;
    state.segments = result.segments;
    state.status = 'ready';
    render({ animateTranscript: true });
    return;
  }

  state.error = describeFailure(result.error);
  state.status = state.error.kind === 'error' ? 'error' : 'no-transcript';
  render();
}

function showEmpty(tab) {
  const url = (tab && tab.url) || '';
  const onYouTube = isYouTubeUrl(url);
  el.emptyTitle.textContent = onYouTube ? 'No video on this page' : 'Open a YouTube video to start';
  el.emptyDesc.textContent = onYouTube
    ? "This YouTube page isn't a video. Open a video or a Short, then click ClipScript to grab its transcript."
    : "ClipScript grabs the transcript of the video you're watching — with the title and link included — ready for ChatGPT.";
  state.status = 'empty';
  render();
}

// ── Master render ───────────────────────────────────────────────────────────

function render({ animateTranscript = false } = {}) {
  forceCloseMenu();

  const { status } = state;
  const isLoading = status === 'loading';
  const isReady = status === 'ready';
  const inMain = isReady || status === 'no-transcript' || status === 'error';

  el.viewLoading.hidden = !isLoading;
  el.viewLoading.setAttribute('aria-hidden', String(!isLoading));
  el.viewEmpty.hidden = status !== 'empty';
  el.viewMain.hidden = !inMain;

  if (inMain) renderVideoCard();

  el.toolbar.hidden = !isReady;
  el.footer.hidden = !isReady;
  el.statePanel.hidden = !(status === 'no-transcript' || status === 'error');
  el.transcriptScroll.hidden = !isReady;
  el.transcriptOverlay.hidden = true;
  el.transcriptScroll.inert = false;
  el.transcriptScroll.removeAttribute('aria-hidden');
  el.transcriptCard.setAttribute('aria-busy', 'false');

  if (isReady) {
    renderTranscript({ animate: animateTranscript });
    renderLangPicker();
    renderFooter();
    renderTimestampsToggle();
    renderOverlay();
  } else if (inMain) {
    renderStatePanel();
  }
}

function renderVideoCard() {
  const info = state.info || {};
  const title = info.title || 'Untitled video';
  el.videoTitle.textContent = title;
  el.videoTitle.title = title;

  const channel = info.channel || '';
  el.videoChannel.textContent = channel;
  el.videoChannel.hidden = !channel;

  let duration = '';
  if (info.isLive) duration = 'Live';
  else if (info.durationSeconds > 0) duration = formatClock(info.durationSeconds, false);
  el.videoDuration.textContent = duration;
  el.videoDuration.hidden = !duration;
  el.videoDot.hidden = !(channel && duration);

  if (state.videoId) {
    const url = `https://i.ytimg.com/vi/${encodeURIComponent(state.videoId)}/mqdefault.jpg`;
    if (el.thumb.dataset.src !== url) {
      el.thumbWrap.classList.remove('is-loaded', 'is-failed');
      el.thumb.dataset.src = url;
      el.thumb.src = url;
    }
  } else {
    el.thumbWrap.classList.remove('is-loaded');
    el.thumbWrap.classList.add('is-failed');
  }
}

function renderStatePanel() {
  const d = state.error;
  if (!d) {
    el.statePanel.hidden = true;
    return;
  }
  el.statePanel.classList.toggle('is-error', state.status === 'error');
  el.stateIcon.replaceChildren(makeIcon(d.icon || 'i-alert'));
  el.stateTitle.textContent = d.title || '';
  el.stateDesc.textContent = d.desc || '';
  el.stateBtn.hidden = !d.retry;
  el.stateBtnLabel.textContent = 'Try again';
}

// ── Transcript viewer ───────────────────────────────────────────────────────

function renderTranscript({ animate = false, keepScroll = false } = {}) {
  const scroller = el.transcriptScroll;
  const previousScroll = scroller.scrollTop;
  const showTs = state.timestamps;
  const withHours = forceHours();

  el.transcriptList.classList.toggle('no-ts', !showTs);

  const frag = document.createDocumentFragment();
  let rowIndex = 0;
  for (const seg of state.segments) {
    const row = document.createElement('div');
    row.className = 'seg';
    row.setAttribute('role', 'listitem');
    if (/^\[.*\]$/.test(seg.text)) row.classList.add('is-marker');

    if (showTs) {
      const clock = formatClock(seg.start, withHours);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ts';
      btn.dataset.t = String(seg.start);
      btn.textContent = clock;
      btn.title = `Jump to ${clock}`;
      btn.setAttribute('aria-label', `Jump to ${clock}`);
      btn.tabIndex = rowIndex === 0 ? 0 : -1;
      row.append(btn);
    }

    const p = document.createElement('p');
    p.className = 'seg-text';
    p.textContent = seg.text;
    row.append(p);

    frag.append(row);
    rowIndex += 1;
  }

  el.transcriptList.replaceChildren(frag);
  scroller.scrollTop = keepScroll ? previousScroll : 0;

  el.transcriptList.classList.remove('is-entering');
  if (animate) {
    // Restart the one-shot entrance animation.
    void el.transcriptList.offsetWidth;
    el.transcriptList.classList.add('is-entering');
  }
}

function renderTimestampsToggle() {
  el.tsToggle.setAttribute('aria-checked', String(state.timestamps));
}

function renderOverlay() {
  const loadingCode = state.loadingLanguage;
  const loading = !!loadingCode;
  el.transcriptOverlay.hidden = !loading;
  el.transcriptScroll.inert = loading;
  if (loading) {
    el.transcriptScroll.setAttribute('aria-hidden', 'true');
    el.transcriptOverlayText.textContent = `Loading ${trackLabel(state.tracks, loadingCode)}…`;
  } else {
    el.transcriptScroll.removeAttribute('aria-hidden');
  }
  el.transcriptCard.setAttribute('aria-busy', String(loading));
}

function toggleTimestamps() {
  if (state.status !== 'ready') return;
  state.timestamps = !state.timestamps;
  clearCopied();
  renderTimestampsToggle();
  renderTranscript({ keepScroll: true });
  try {
    const pending = chrome.storage.local.set({ timestamps: state.timestamps });
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {
    /* preference is best-effort */
  }
}

async function jumpTo(seconds, label) {
  const mine = ++seekSeq;
  const { tabId, videoId } = state;
  let ok = false;
  try {
    ok = (await callInPage(tabId, seekVideoInPage, [videoId, seconds])) === true;
  } catch {
    ok = false;
  }
  if (mine !== seekSeq) return;
  if (ok) showToast(`Jumped to ${label}`, 'success', 'i-play', 1400);
  else showToast("Couldn't jump — reload the video page", 'error', 'i-alert', 2200);
}

function onTranscriptClick(e) {
  const btn = e.target && e.target.closest ? e.target.closest('.ts') : null;
  if (!btn || !el.transcriptList.contains(btn)) return;
  const seconds = Number(btn.dataset.t);
  if (!Number.isFinite(seconds)) return;
  jumpTo(seconds, btn.textContent || formatClock(seconds, forceHours()));
}

function onTranscriptKeydown(e) {
  const btn = e.target && e.target.closest ? e.target.closest('.ts') : null;
  if (!btn) return;
  const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
  if (!keys.includes(e.key)) return;
  const buttons = Array.from(el.transcriptList.querySelectorAll('.ts'));
  let index = buttons.indexOf(btn);
  if (index < 0) return;
  if (e.key === 'ArrowDown') index = Math.min(buttons.length - 1, index + 1);
  else if (e.key === 'ArrowUp') index = Math.max(0, index - 1);
  else if (e.key === 'Home') index = 0;
  else index = buttons.length - 1;
  e.preventDefault();
  buttons.forEach((b, i) => {
    b.tabIndex = i === index ? 0 : -1;
  });
  buttons[index].focus();
}

// ── Language picker ─────────────────────────────────────────────────────────

function languageButtonLabel(code) {
  if (!code) return 'Transcript';
  const track = state.tracks.find((t) => t.code.toLowerCase() === String(code).toLowerCase());
  if (!track) return languageLabel(code);
  return track.isAsr ? `${track.label} · Auto` : track.label;
}

function renderLangPicker() {
  const count = state.tracks.length;
  const isStatic = count === 1;
  el.langPicker.hidden = count === 0;
  el.langPicker.classList.toggle('is-static', isStatic);
  el.langPicker.classList.toggle('is-busy', !!state.loadingLanguage);
  el.langPicker.classList.toggle('is-open', state.menuOpen);
  el.langButton.disabled = isStatic;
  el.langButton.tabIndex = isStatic ? -1 : 0;
  el.langButton.setAttribute('aria-expanded', String(state.menuOpen));
  el.langLabel.textContent = languageButtonLabel(state.lang);
}

function hideMenuDom() {
  el.langMenu.hidden = true;
  el.langPicker.classList.remove('is-open');
  el.langButton.setAttribute('aria-expanded', 'false');
  el.langSearch.value = '';
  el.langSearch.setAttribute('aria-expanded', 'false');
  el.langSearch.removeAttribute('aria-activedescendant');
  el.langList.removeAttribute('aria-activedescendant');
}

function forceCloseMenu() {
  state.menuOpen = false;
  state.menuFilter = '';
  state.menuActive = -1;
  state.menuVisible = [];
  hideMenuDom();
}

function closeMenu({ focusButton = false } = {}) {
  const wasOpen = state.menuOpen;
  forceCloseMenu();
  if (wasOpen && focusButton && !el.langButton.disabled) el.langButton.focus();
}

function visibleTracks() {
  const tokens = state.menuFilter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return state.tracks.slice();
  return state.tracks.filter((track) => {
    const hay = `${track.label} ${track.code}`.toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

function applyMenuActive(scroll = false) {
  const options = el.langList.children;
  for (let i = 0; i < options.length; i += 1) {
    options[i].classList.toggle('is-active', i === state.menuActive);
  }
  const active =
    state.menuActive >= 0 && state.menuActive < options.length ? options[state.menuActive] : null;
  if (active) {
    if (scroll) active.scrollIntoView({ block: 'nearest' });
    el.langList.setAttribute('aria-activedescendant', active.id);
    if (!el.langSearchWrap.hidden) el.langSearch.setAttribute('aria-activedescendant', active.id);
    else el.langSearch.removeAttribute('aria-activedescendant');
  } else {
    el.langList.removeAttribute('aria-activedescendant');
    el.langSearch.removeAttribute('aria-activedescendant');
  }
}

function populateMenuOptions({ resetActive = false } = {}) {
  const visible = visibleTracks();
  state.menuVisible = visible;
  if (resetActive || state.menuActive < 0 || state.menuActive >= visible.length) {
    const selected = (state.lang || '').toLowerCase();
    const selectedIndex = visible.findIndex((track) => track.code.toLowerCase() === selected);
    state.menuActive = selectedIndex >= 0 ? selectedIndex : visible.length ? 0 : -1;
  }

  const frag = document.createDocumentFragment();
  visible.forEach((track, index) => {
    const li = document.createElement('li');
    li.className = 'lang-option';
    li.id = `lang-opt-${index}`;
    li.setAttribute('role', 'option');
    li.dataset.code = track.code;
    li.setAttribute('aria-selected', String(track.code.toLowerCase() === (state.lang || '').toLowerCase()));

    const label = document.createElement('span');
    label.className = 'lang-option-label';
    label.textContent = track.label;
    li.append(label);

    if (track.isAsr) {
      const badge = document.createElement('span');
      badge.className = 'lang-badge';
      badge.textContent = 'Auto';
      li.append(badge);
    }

    li.append(makeIcon('i-check', 'icon lang-check'));
    frag.append(li);
  });

  el.langList.replaceChildren(frag);
  el.langList.hidden = visible.length === 0;
  el.langEmpty.hidden = visible.length > 0;
  applyMenuActive(true);
}

function moveMenuActive(delta) {
  const count = state.menuVisible.length;
  if (!count) return;
  const next = Math.max(0, Math.min(count - 1, state.menuActive + delta));
  if (next === state.menuActive) return;
  state.menuActive = next;
  applyMenuActive(true);
}

function setMenuActive(index, scroll = false) {
  const count = state.menuVisible.length;
  if (!count) return;
  const next = Math.max(0, Math.min(count - 1, index));
  if (next === state.menuActive) return;
  state.menuActive = next;
  applyMenuActive(scroll);
}

function openMenu() {
  if (state.status !== 'ready' || state.tracks.length < 2 || state.loadingLanguage || state.menuOpen) {
    return;
  }
  state.menuOpen = true;
  state.menuFilter = '';
  const showSearch = state.tracks.length > 8;

  el.langSearchWrap.hidden = !showSearch;
  el.langSearch.value = '';
  el.langSearch.setAttribute('aria-expanded', 'true');
  el.langPicker.classList.add('is-open');
  el.langButton.setAttribute('aria-expanded', 'true');
  el.langMenu.hidden = false;
  populateMenuOptions({ resetActive: true });

  if (showSearch) el.langSearch.focus({ preventScroll: true });
  else el.langList.focus({ preventScroll: true });
}

function onMenuKeydown(e) {
  if (!state.menuOpen) return;
  const inSearch = e.target === el.langSearch;

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    moveMenuActive(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    moveMenuActive(-1);
  } else if (e.key === 'Home' && !inSearch) {
    e.preventDefault();
    setMenuActive(0, true);
  } else if (e.key === 'End' && !inSearch) {
    e.preventDefault();
    setMenuActive(state.menuVisible.length - 1, true);
  } else if (e.key === 'Enter') {
    if (e.isComposing) return;
    const track = state.menuVisible[state.menuActive];
    if (track) {
      e.preventDefault();
      selectLanguage(track.code);
    }
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeMenu({ focusButton: true });
  } else if (e.key === 'Tab') {
    setTimeout(() => {
      if (state.menuOpen) closeMenu({ focusButton: false });
    }, 0);
  }
}

function onLangListClick(e) {
  const option = e.target && e.target.closest ? e.target.closest('.lang-option') : null;
  if (!option || !el.langList.contains(option)) return;
  selectLanguage(option.dataset.code || '');
}

function onLangListMouseOver(e) {
  if (!state.menuOpen) return;
  const option = e.target && e.target.closest ? e.target.closest('.lang-option') : null;
  if (!option || !el.langList.contains(option)) return;
  const index = Array.prototype.indexOf.call(el.langList.children, option);
  if (index >= 0 && index !== state.menuActive) {
    state.menuActive = index;
    applyMenuActive(false);
  }
}

async function selectLanguage(code) {
  if (!code || state.status !== 'ready') return;
  const same = !!state.lang && state.lang.toLowerCase() === code.toLowerCase();
  const canSwitch = state.tracks.length > 1 && !state.loadingLanguage && !same;
  closeMenu({ focusButton: true });
  if (!canSwitch) return;

  const seq = ++state.requestSeq;
  const { tabId, videoId } = state;
  state.loadingLanguage = code;
  clearCopied();
  renderLangPicker();
  renderOverlay();

  let res;
  try {
    res = await callInPage(tabId, fetchTranscriptInPage, [videoId, code]);
  } catch {
    res = { ok: false, error: 'INJECTION' };
  }
  if (seq !== state.requestSeq) return;

  state.loadingLanguage = null;
  const segments = res && res.ok ? normalizeSegments(res.segments) : [];
  if (segments.length) {
    state.lang = code;
    state.segments = segments;
    renderTranscript({ animate: true });
    renderLangPicker();
    renderOverlay();
    renderFooter();
    return;
  }

  renderLangPicker();
  renderOverlay();

  const label = trackLabel(state.tracks, code);
  let message = `Couldn't load ${label}. Try again.`;
  if (res && res.error === 'HTTP' && (res.status === 400 || res.status === 404)) {
    message = `${label} isn't available for this video.`;
  } else if (res && res.error === 'NO_TRANSCRIPT') {
    message = `No ${label} transcript for this video.`;
  } else if (res && res.error === 'TIMEOUT') {
    message = `${label} took too long to load. Try again.`;
  }
  showToast(message, 'error', 'i-alert', 2800);
}

// ── Footer, copying & toast ─────────────────────────────────────────────────

function renderCopyButtons() {
  const contextCopied = activeCopy === 'context';
  const plainCopied = activeCopy === 'plain';
  el.copyContext.classList.toggle('is-copied', contextCopied);
  el.copyContextLabel.textContent = contextCopied ? 'Copied!' : 'Copy with context';
  el.copyPlain.classList.toggle('is-copied', plainCopied);
  el.copyPlainLabel.textContent = plainCopied ? 'Copied!' : 'Copy transcript';
}

function clearCopied() {
  clearTimeout(copiedTimer);
  activeCopy = null;
  renderCopyButtons();
}

function renderFooter() {
  const stats = statsFor(state.segments);
  const parts = [];
  if (stats.words > 0) {
    if (stats.cjkDominant) {
      parts.push(`${formatWordCount(stats.words)} characters`);
    } else {
      parts.push(`${formatWordCount(stats.words)} ${stats.words === 1 ? 'word' : 'words'}`);
      if (stats.words >= 150) parts.push(`~${stats.minutes} min read`);
    }
  }
  el.stats.textContent = parts.join(' · ');

  const disabled = state.status !== 'ready' || state.segments.length === 0;
  el.copyContext.disabled = disabled;
  el.copyPlain.disabled = disabled;
  renderCopyButtons();
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back to execCommand below */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
    document.body.append(area);

    const selection = document.getSelection();
    const previousRange =
      selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;

    area.select();
    area.setSelectionRange(0, area.value.length);
    const ok = document.execCommand('copy');
    area.remove();

    if (previousRange && selection) {
      selection.removeAllRanges();
      selection.addRange(previousRange);
    }
    return ok;
  } catch {
    return false;
  }
}

async function handleCopy(kind) {
  if (state.status !== 'ready' || !state.segments.length) return;
  const info = state.info || {};
  const withHours = forceHours();

  const text =
    kind === 'context'
      ? buildContext({
          title: info.title || 'Untitled video',
          channel: info.channel || '',
          url: canonicalWatchUrl(state.videoId),
          segments: state.segments,
          timestamps: state.timestamps,
          forceHours: withHours,
        })
      : buildTranscript(state.segments, { timestamps: state.timestamps, forceHours: withHours });

  const ok = await copyText(text);
  if (!ok) {
    showToast("Couldn't copy — try clicking again", 'error', 'i-alert', 2600);
    return;
  }

  activeCopy = kind;
  renderCopyButtons();
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    activeCopy = null;
    renderCopyButtons();
  }, 1900);

  if (kind === 'context') showToast('Copied with title & link — ready to paste', 'success', 'i-check');
  else showToast('Transcript copied', 'success', 'i-check');
}

function showToast(message, kind = 'success', icon = 'i-check', duration = 2200) {
  clearTimeout(toastTimer);
  const toast = el.toast;
  toast.className = `toast is-${kind}`;
  toast.replaceChildren();
  if (icon) toast.append(makeIcon(icon, 'icon toast-icon'));
  const text = document.createElement('span');
  text.textContent = message;
  toast.append(text);

  void toast.offsetWidth;
  toast.classList.add('is-visible');

  toastTimer = setTimeout(() => {
    toast.classList.remove('is-visible');
  }, duration);
}

function hideToast() {
  clearTimeout(toastTimer);
  el.toast.classList.remove('is-visible');
}

// ── Events & boot ───────────────────────────────────────────────────────────

function bindEvents() {
  el.langButton.addEventListener('click', () => {
    if (state.menuOpen) closeMenu({ focusButton: true });
    else openMenu();
  });
  el.langMenu.addEventListener('keydown', onMenuKeydown);
  el.langList.addEventListener('click', onLangListClick);
  el.langList.addEventListener('mouseover', onLangListMouseOver);
  el.langSearch.addEventListener('input', () => {
    state.menuFilter = el.langSearch.value;
    populateMenuOptions({ resetActive: true });
  });

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (state.menuOpen && !el.langPicker.contains(e.target)) closeMenu({ focusButton: false });
    },
    true,
  );
  window.addEventListener('blur', () => {
    if (state.menuOpen) closeMenu({ focusButton: false });
  });

  el.tsToggle.addEventListener('click', toggleTimestamps);

  el.transcriptList.addEventListener('click', onTranscriptClick);
  el.transcriptList.addEventListener('keydown', onTranscriptKeydown);

  el.copyContext.addEventListener('click', () => handleCopy('context'));
  el.copyPlain.addEventListener('click', () => handleCopy('plain'));

  el.stateBtn.addEventListener('click', () => {
    if (state.videoId) loadVideo();
  });

  el.thumb.addEventListener('load', () => {
    el.thumbWrap.classList.remove('is-failed');
    el.thumbWrap.classList.add('is-loaded');
  });
  el.thumb.addEventListener('error', () => {
    el.thumbWrap.classList.remove('is-loaded');
    el.thumbWrap.classList.add('is-failed');
  });
}

async function init() {
  bindEvents();
  el.transcriptList.setAttribute('role', 'list');
  el.transcriptOverlay.setAttribute('role', 'status');
  el.transcriptOverlay.setAttribute('aria-live', 'polite');

  try {
    const saved = await chrome.storage.local.get({ timestamps: true });
    state.timestamps = saved.timestamps !== false;
  } catch {
    /* keep default */
  }
  renderTimestampsToggle();

  let tab = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs && tabs[0];
  } catch {
    /* fall through to empty state */
  }

  const videoId = tab && tab.id != null ? parseVideoId(tab.url || '') : null;
  if (!videoId) {
    showEmpty(tab);
    return;
  }

  state.tabId = tab.id;
  state.videoId = videoId;
  await loadVideo();
}

init().catch((err) => {
  console.error('[ClipScript] init failed', err);
  state.status = 'error';
  state.error = {
    kind: 'error',
    icon: 'i-alert',
    title: "Couldn't load ClipScript",
    desc: 'Reload the video page and click the ClipScript icon again.',
    retry: false,
  };
  render();
});
