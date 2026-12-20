// Pure helpers shared by the popup and the unit tests.
// No DOM, chrome.* APIs, or network access in this file.

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
]);

const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

/** Collapse whitespace and strip zero-width characters. */
export function cleanText(value) {
  if (value == null) return '';
  return String(value).replace(ZERO_WIDTH_RE, '').replace(/\s+/g, ' ').trim();
}

/**
 * Extract the 11-character video id from a YouTube URL.
 * Supports /watch, /shorts, /live, /embed, /v and youtu.be links.
 */
export function parseVideoId(input) {
  if (typeof input !== 'string' || !input) return null;
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const host = url.hostname.toLowerCase();
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0] || '';
    return VIDEO_ID_RE.test(id) ? id : null;
  }
  if (!YOUTUBE_HOSTS.has(host)) return null;

  if (url.pathname === '/watch' || url.pathname === '/watch/') {
    const id = url.searchParams.get('v') || '';
    return VIDEO_ID_RE.test(id) ? id : null;
  }
  const match = url.pathname.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
  return match ? match[1] : null;
}

/** Whether a URL points at a YouTube page of any kind (video or not). */
export function isYouTubeUrl(input) {
  try {
    const host = new URL(input).hostname.toLowerCase();
    return host === 'youtu.be' || host.endsWith('.youtube.com') || host === 'youtube.com';
  } catch {
    return false;
  }
}

export function canonicalWatchUrl(videoId) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** Lowercase base language subtag: "es-419" -> "es", "zh-CN" -> "zh". */
export function baseLang(code) {
  return String(code || '').toLowerCase().split(/[-_]/)[0];
}

/** Format seconds as m:ss, or h:mm:ss when needed (or forced for a whole video). */
export function formatClock(input, forceHours = false) {
  let total = Number(input);
  if (!Number.isFinite(total) || total < 0) total = 0;
  total = Math.floor(total);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  if (h > 0 || forceHours) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}

let displayNames = null;
function getDisplayNames() {
  if (displayNames) return displayNames;
  try {
    displayNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
  } catch {
    displayNames = null;
  }
  return displayNames;
}

/** Human-readable English name for a language code, e.g. "es-419" -> "Latin American Spanish". */
export function languageLabel(code) {
  if (!code) return 'Unknown language';
  const dn = getDisplayNames();
  if (dn) {
    try {
      const label = dn.of(code);
      if (label) return label;
    } catch {
      /* fall through */
    }
  }
  return String(code);
}

/**
 * Normalise raw caption tracks from YouTube's player response:
 * - collapse duplicates (manual captions win over auto-generated for the same code)
 * - attach readable labels
 * - sort manual languages first, then auto-generated, each alphabetically
 */
export function normalizeTracks(rawTracks) {
  const byCode = new Map();
  for (const raw of Array.isArray(rawTracks) ? rawTracks : []) {
    if (!raw || !raw.code) continue;
    const code = String(raw.code);
    const key = code.toLowerCase();
    const isAsr = !!raw.isAsr;
    const previous = byCode.get(key);
    if (previous && !previous.isAsr && isAsr) continue;
    byCode.set(key, {
      code,
      isAsr,
      ytName: cleanText(raw.name || raw.ytName || '').replace(/\s*\(auto-generated\)\s*$/i, ''),
    });
  }

  const tracks = [...byCode.values()].map((t) => ({ ...t, label: '' }));
  for (const track of tracks) {
    let label = languageLabel(track.code);
    if (!label || label.toLowerCase() === track.code.toLowerCase()) {
      label = track.ytName || track.code;
    }
    track.label = label;
  }

  // Disambiguate languages that share a display name (rare, e.g. duplicate codes).
  const counts = new Map();
  for (const track of tracks) {
    const key = track.label.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const track of tracks) {
    if ((counts.get(track.label.toLowerCase()) || 0) > 1) {
      track.label = `${track.label} (${track.code})`;
    }
    delete track.ytName;
  }

  tracks.sort(
    (a, b) => Number(a.isAsr) - Number(b.isAsr) || a.label.localeCompare(b.label, 'en'),
  );
  return tracks;
}

/**
 * Order language codes by how likely the user wants them:
 * 1. their UI language (exact region first, then generic language before regional variants)
 * 2. the video's default caption track (usually the original spoken language)
 * 3. remaining manual captions, then auto-generated ones
 */
export function rankLanguages(tracks, originalCode, uiLang) {
  const list = Array.isArray(tracks) ? tracks : [];
  const ranked = [];
  const seen = new Set();
  const push = (track) => {
    if (track && !seen.has(track.code.toLowerCase())) {
      seen.add(track.code.toLowerCase());
      ranked.push(track.code);
    }
  };
  const byPreference = (a, b) =>
    Number(a.isAsr) - Number(b.isAsr) ||
    Number(a.code.includes('-')) - Number(b.code.includes('-')) ||
    a.label.localeCompare(b.label, 'en');

  const sorted = [...list].sort(byPreference);
  const ui = String(uiLang || '').toLowerCase();
  const uiBase = baseLang(ui);

  if (ui) {
    const exact = sorted.find((t) => t.code.toLowerCase() === ui);
    if (exact) push(exact);
    if (uiBase) {
      for (const track of sorted) {
        if (baseLang(track.code) === uiBase) push(track);
      }
    }
  }

  const original = String(originalCode || '').toLowerCase();
  if (original) {
    const exact = list.find((t) => t.code.toLowerCase() === original);
    if (exact) push(exact);
    const originalBase = baseLang(original);
    if (originalBase) {
      for (const track of sorted) {
        if (baseLang(track.code) === originalBase) push(track);
      }
    }
  }

  for (const track of sorted) push(track);
  return ranked;
}

/** Label for a language code in the current track list. */
export function trackLabel(tracks, code) {
  const wanted = String(code || '').toLowerCase();
  const track = (tracks || []).find((t) => t.code.toLowerCase() === wanted);
  if (!track) return languageLabel(code);
  return track.label;
}

/** Word count + reading estimate for a list of transcript segments. */
export function statsFor(segments) {
  const text = (segments || []).map((s) => s && s.text ? s.text : '').join(' ');
  const cjkMatches = text.match(CJK_RE);
  const cjk = cjkMatches ? cjkMatches.length : 0;
  const latinWords = text
    .replace(CJK_RE, ' ')
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  const words = cjk + latinWords;
  const cjkDominant = words > 0 && cjk / words > 0.2;
  const minutes = Math.max(1, Math.round(words / 200));
  return { words, minutes, cjkDominant };
}

export function formatWordCount(words) {
  try {
    return new Intl.NumberFormat('en-US').format(words);
  } catch {
    return String(words);
  }
}

/** Build the copyable transcript text: one paragraph per segment, separated by blank lines. */
export function buildTranscript(segments, options = {}) {
  const { timestamps = true, forceHours = false } = options;
  return (segments || [])
    .map((segment) => {
      const text = cleanText(segment && segment.text);
      if (!text) return '';
      return timestamps ? `[${formatClock(segment.start, forceHours)}] ${text}` : text;
    })
    .filter(Boolean)
    .join('\n\n');
}

/** Build the "Copy with context" payload: video title, channel, URL, then the transcript. */
export function buildContext(options) {
  const { title, channel, url, segments, timestamps = true, forceHours = false } = options || {};
  const lines = [`Video: ${cleanText(title) || 'Untitled video'}`];
  const channelName = cleanText(channel);
  if (channelName) lines.push(`Channel: ${channelName}`);
  if (url) lines.push(`URL: ${url}`);
  const body = buildTranscript(segments, { timestamps, forceHours });
  return `${lines.join('\n')}\n\nTranscript:\n${body}`;
}
