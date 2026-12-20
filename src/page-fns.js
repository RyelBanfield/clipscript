// Functions injected directly into YouTube's MAIN world with
// chrome.scripting.executeScript({ world: "MAIN", func }).
//
// IMPORTANT: every exported function here must be completely self-contained.
// Chrome serialises the function with Function.prototype.toString() and runs it
// inside the page, so it cannot reference imports or module-level variables.

/**
 * Read the current video's metadata and caption tracks from the page.
 * Tries the live player first (survives YouTube's single-page navigation), then
 * the server-rendered player response, then a fresh copy of the watch page.
 */
export async function readVideoContext(videoId) {
  const clean = (value) =>
    value == null
      ? ''
      : String(value)
          .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
  const matches = (response) =>
    !!(response && response.videoDetails && response.videoDetails.videoId === videoId);

  const readPlayer = (el) => {
    try {
      if (!el || typeof el.getPlayerResponse !== 'function') return null;
      const response = el.getPlayerResponse();
      return matches(response) ? response : null;
    } catch {
      return null;
    }
  };

  let playerResponse = null;
  const selectors = [
    '#movie_player',
    '#shorts-player',
    'ytd-reel-video-renderer[is-active] #shorts-player',
    'ytd-reel-video-renderer[is-active] .html5-video-player',
    '.html5-video-player',
  ];
  for (const selector of selectors) {
    if (playerResponse) break;
    for (const el of document.querySelectorAll(selector)) {
      const response = readPlayer(el);
      if (response) {
        playerResponse = response;
        break;
      }
    }
  }
  if (!playerResponse) {
    try {
      if (matches(window.ytInitialPlayerResponse)) {
        playerResponse = window.ytInitialPlayerResponse;
      }
    } catch {
      /* ignore */
    }
  }

  const extractFromHtml = (html) => {
    try {
      const match = html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});(?:var|<\/script>)/s);
      if (!match) return null;
      const parsed = JSON.parse(match[1]);
      return matches(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  let htmlAttempted = false;
  let htmlResponse = null;
  const loadFromHtml = async () => {
    if (htmlAttempted) return htmlResponse;
    htmlAttempted = true;
    try {
      const res = await fetch(`/watch?v=${encodeURIComponent(videoId)}&hl=en`, {
        credentials: 'same-origin',
      });
      if (res.ok) htmlResponse = extractFromHtml(await res.text());
    } catch {
      /* ignore */
    }
    return htmlResponse;
  };

  if (!playerResponse) playerResponse = await loadFromHtml();

  // The live player occasionally omits caption tracks; the server-rendered
  // response for this same video may still have them.
  let captionSource = playerResponse;
  if (!captionSource || !captionSource.captions) {
    let initial = null;
    try {
      if (matches(window.ytInitialPlayerResponse)) initial = window.ytInitialPlayerResponse;
    } catch {
      /* ignore */
    }
    if (initial && initial.captions) captionSource = initial;
    else if (!captionSource) captionSource = await loadFromHtml();
  }

  const renderer =
    captionSource && captionSource.captions && captionSource.captions.playerCaptionsTracklistRenderer;
  const rawTracks =
    renderer && Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];

  const tracks = [];
  for (const track of rawTracks) {
    if (!track || !track.languageCode) continue;
    const nameObj = track.name;
    const name = nameObj
      ? nameObj.simpleText ||
        (Array.isArray(nameObj.runs) ? nameObj.runs.map((run) => (run && run.text) || '').join('') : '')
      : '';
    tracks.push({
      code: String(track.languageCode),
      isAsr: track.kind === 'asr',
      name: clean(name),
    });
  }

  let defaultCaptionLanguage = null;
  if (renderer) {
    const audioTracks = Array.isArray(renderer.audioTracks) ? renderer.audioTracks : [];
    const defaultAudio = audioTracks[renderer.defaultAudioTrackIndex || 0] || null;
    const index =
      defaultAudio && typeof defaultAudio.defaultCaptionTrackIndex === 'number'
        ? defaultAudio.defaultCaptionTrackIndex
        : -1;
    const defaultTrack = index >= 0 ? rawTracks[index] : null;
    if (defaultTrack && defaultTrack.languageCode) {
      defaultCaptionLanguage = String(defaultTrack.languageCode);
    }
  }

  const details = (playerResponse && playerResponse.videoDetails) || null;

  let title = clean(details && details.title);
  if (!title) {
    const titleEl = document.querySelector(
      'ytd-watch-metadata h1 yt-formatted-string, #title h1 yt-formatted-string, ytd-reel-video-renderer[is-active] h2',
    );
    title = clean(titleEl && titleEl.textContent);
  }
  if (!title) {
    title = clean(document.title.replace(/\s+-\s+YouTube\s*$/i, ''));
  }

  let channel = clean(details && details.author);
  if (!channel) {
    const channelEl = document.querySelector(
      'ytd-video-owner-renderer ytd-channel-name a, ytd-video-owner-renderer #channel-name a, #owner #channel-name a',
    );
    channel = clean(channelEl && channelEl.textContent);
  }

  let durationSeconds = Number(details && details.lengthSeconds);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    const video = document.querySelector('video');
    const duration = video && Number(video.duration);
    durationSeconds = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
  }
  const isLive = !!(details && details.isLive);
  if (isLive) durationSeconds = 0;

  const playability = (playerResponse && playerResponse.playabilityStatus) || null;

  return {
    title,
    channel,
    durationSeconds,
    isLive,
    tracks,
    defaultCaptionLanguage,
    playability: playability ? { status: playability.status || null } : null,
  };
}

/**
 * Fetch the full transcript through the same request YouTube's own modern
 * "Show transcript" panel makes: POST /youtubei/v1/get_panel with
 * panelId "PAmodern_transcript_view".
 *
 * Unlike caption URLs (/api/timedtext), this endpoint does not require a
 * PoToken, so it works for both manual and auto-generated captions.
 *
 * `hl` chooses the caption track: YouTube returns the track matching that
 * language code when available and its default track otherwise.
 *
 * Returns { ok: true, segments: [{ start, text }], language } or
 * { ok: false, error, status? }.
 */
export async function fetchTranscriptInPage(videoId, hl) {
  const clean = (value) =>
    value == null
      ? ''
      : String(value)
          .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
          .replace(/\s+/g, ' ')
          .trim();

  const parseClock = (raw) => {
    if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw);
    if (typeof raw !== 'string') return 0;
    // Normalise non-Latin digits some locales use in timestamps (e.g. ٠:١٨).
    const normalized = raw
      .trim()
      .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[\uff10-\uff19]/g, (d) => String(d.charCodeAt(0) - 0xff10));
    if (!normalized) return 0;
    if (/^\d+(\.\d+)?$/.test(normalized)) return Number(normalized);
    let total = 0;
    for (const part of normalized.split(':')) {
      const value = Number(part);
      if (!Number.isFinite(value)) return 0;
      total = total * 60 + value;
    }
    return total;
  };

  // Protobuf params for the modern transcript panel:
  // field 149 (length-delimited) { field 1: videoId (string), field 3: 2 }
  const transcriptParams = (() => {
    const varint = (input) => {
      const bytes = [];
      let value = input;
      while (value > 0x7f) {
        bytes.push((value & 0x7f) | 0x80);
        value >>>= 7;
      }
      bytes.push(value);
      return bytes;
    };
    const id = Array.from(new TextEncoder().encode(videoId));
    const inner = [0x0a, id.length, ...id, 0x18, 0x02];
    const bytes = [...varint((149 << 3) | 2), ...varint(inner.length), ...inner];
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  })();

  // Innertube context comes from the page's own ytcfg.
  const cfg = (typeof window !== 'undefined' && window.ytcfg) || null;
  const getCfg = (key) => {
    try {
      if (cfg && typeof cfg.get === 'function') {
        const value = cfg.get(key);
        if (value !== undefined && value !== null) return value;
      }
    } catch {
      /* ignore */
    }
    try {
      return cfg && cfg.data_ ? cfg.data_[key] : undefined;
    } catch {
      return undefined;
    }
  };

  let context = getCfg('INNERTUBE_CONTEXT');
  let clientVersion = getCfg('INNERTUBE_CLIENT_VERSION');
  if (!clientVersion && context && context.client) clientVersion = context.client.clientVersion;

  // Fallback: read the config out of a fresh copy of the watch page.
  if (!context || !clientVersion) {
    try {
      const res = await fetch(`/watch?v=${encodeURIComponent(videoId)}&hl=en`, {
        credentials: 'same-origin',
      });
      if (res.ok) {
        const html = await res.text();
        const re = /ytcfg\.set\((\{.+?\})\);/gs;
        let match;
        while ((match = re.exec(html))) {
          try {
            const parsed = JSON.parse(match[1]);
            if (!context && parsed.INNERTUBE_CONTEXT) context = parsed.INNERTUBE_CONTEXT;
            if (!clientVersion && parsed.INNERTUBE_CLIENT_VERSION) {
              clientVersion = parsed.INNERTUBE_CLIENT_VERSION;
            }
            if (context && clientVersion) break;
          } catch {
            /* ignore malformed block */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (!context || !clientVersion) return { ok: false, error: 'NO_CONFIG' };

  let clientContext;
  try {
    clientContext = JSON.parse(JSON.stringify(context));
  } catch {
    clientContext = context;
  }
  if (!clientContext.client) clientContext.client = {};
  clientContext.client.hl = hl || clientContext.client.hl || 'en';
  clientContext.client.originalUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;

  const runsText = (runs) =>
    Array.isArray(runs) ? runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('') : '';

  const collectSegments = (root) => {
    const out = [];
    const visit = (node, parentTs) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, parentTs);
        return;
      }
      const modern = node.transcriptSegmentViewModel;
      if (modern && typeof modern === 'object') {
        const text = clean(
          modern.simpleText ||
            (modern.text && modern.text.content) ||
            runsText(modern.snippet && modern.snippet.runs),
        );
        if (text) {
          out.push({
            start: parseClock(modern.timestamp != null ? modern.timestamp : parentTs),
            text,
          });
        }
        return;
      }
      const legacy = node.transcriptSegmentRenderer;
      if (legacy && typeof legacy === 'object') {
        const text = clean(
          runsText(legacy.snippet && legacy.snippet.runs) ||
            (legacy.snippet && legacy.snippet.simpleText) ||
            legacy.text,
        );
        let start = 0;
        if (legacy.startMs != null) start = Number(legacy.startMs) / 1000;
        else start = parseClock(legacy.timestamp != null ? legacy.timestamp : parentTs);
        if (text) out.push({ start: Number.isFinite(start) && start > 0 ? start : 0, text });
        return;
      }
      let ts = parentTs;
      if (typeof node.timestamp === 'string' || typeof node.timestamp === 'number') {
        ts = node.timestamp;
      }
      for (const key in node) visit(node[key], ts);
    };
    visit(root, undefined);
    return out;
  };

  const findContinuation = (root) => {
    let token = null;
    const visit = (node) => {
      if (token || !node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) {
          visit(item);
          if (token) return;
        }
        return;
      }
      const item = node.continuationItemRenderer;
      if (item && typeof item === 'object') {
        const command =
          (item.continuationEndpoint && item.continuationEndpoint.continuationCommand) ||
          (item.button &&
            item.button.buttonRenderer &&
            item.button.buttonRenderer.command &&
            item.button.buttonRenderer.command.continuationCommand) ||
          null;
        if (command && typeof command.token === 'string') {
          token = command.token;
          return;
        }
      }
      for (const key in node) {
        visit(node[key]);
        if (token) return;
      }
    };
    visit(root);
    return token;
  };

  const headers = {
    'Content-Type': 'application/json',
    'X-Youtube-Client-Name': '1',
    'X-Youtube-Client-Version': String(clientVersion),
  };
  const endpoint = '/youtubei/v1/get_panel?prettyPrint=false';
  const segments = [];
  const seenTokens = new Set();
  let body = {
    panelId: 'PAmodern_transcript_view',
    params: transcriptParams,
    context: clientContext,
  };

  for (let page = 0; page < 25; page++) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 20000) : null;
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      });
    } catch (err) {
      if (timer) clearTimeout(timer);
      const aborted = !!err && (err.name === 'AbortError' || err.name === 'TimeoutError');
      return { ok: false, error: aborted ? 'TIMEOUT' : 'NETWORK' };
    }
    if (timer) clearTimeout(timer);
    if (!res.ok) return { ok: false, error: 'HTTP', status: res.status };

    let data;
    try {
      data = await res.json();
    } catch {
      return { ok: false, error: 'BAD_RESPONSE' };
    }

    const root = data && data.content ? data.content : data;
    let found = collectSegments(root);
    if (!found.length && root !== data) found = collectSegments(data);
    if (found.length) segments.push(...found);

    const next = findContinuation(root);
    if (!next || seenTokens.has(next)) break;
    seenTokens.add(next);
    body = { context: clientContext, continuation: next };
  }

  if (!segments.length) return { ok: false, error: 'NO_TRANSCRIPT' };
  return { ok: true, segments, language: clientContext.client.hl };
}

/** Seek the YouTube player in this tab to a timestamp (seconds). */
export function seekVideoInPage(videoId, seconds) {
  try {
    const players = Array.from(
      document.querySelectorAll('#movie_player, #shorts-player, .html5-video-player'),
    );
    const target = Number(seconds);
    if (!Number.isFinite(target) || target < 0) return false;
    for (const el of players) {
      try {
        if (typeof el.getPlayerResponse === 'function') {
          const response = el.getPlayerResponse();
          const id = response && response.videoDetails && response.videoDetails.videoId;
          if (id && id !== videoId) continue;
        }
        if (typeof el.seekTo === 'function') {
          el.seekTo(target, true);
          return true;
        }
      } catch {
        /* try the next player */
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}
