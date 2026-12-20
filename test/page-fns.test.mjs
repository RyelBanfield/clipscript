import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fetchTranscriptInPage, readVideoContext, seekVideoInPage } from '../src/page-fns.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ID = 'MqqWxZLzWQM';
const VERSION = '2.20260101.00.00';

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function mockYtcfg(client = {}, version = VERSION) {
  const data = {
    INNERTUBE_CONTEXT: {
      client: { hl: 'en', gl: 'US', clientName: 'WEB', clientVersion: version, ...client },
    },
    INNERTUBE_CLIENT_VERSION: version,
  };
  return {
    get(key) {
      return data[key];
    },
    data_: data,
  };
}

const GLOBAL_KEYS = ['window', 'document', 'fetch'];

async function withEnv(overrides, fn) {
  const saved = new Map();
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (Object.prototype.hasOwnProperty.call(overrides, key) && overrides[key] !== undefined) {
      globalThis[key] = overrides[key];
    } else {
      delete globalThis[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of GLOBAL_KEYS) {
      const desc = saved.get(key);
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  }
}

function mockDom({ title = 'YouTube', players = {}, single = {} } = {}) {
  return {
    title,
    querySelectorAll(selector) {
      return players[selector] || [];
    },
    querySelector(selector) {
      return single[selector] || null;
    },
  };
}

function videoHtml(response) {
  return `<html><body><script>var ytInitialPlayerResponse = ${JSON.stringify(response)};var meta = 1;</script></body></html>`;
}

function richResponse(overrides = {}) {
  const videoId = overrides.videoId || ID;
  return {
    videoDetails: {
      videoId,
      title: overrides.title || 'Deep Dive',
      author: 'Author Name',
      lengthSeconds: '654',
      isLive: false,
    },
    playabilityStatus: overrides.playabilityStatus || { status: 'OK' },
    ...(overrides.captions !== undefined ? { captions: overrides.captions } : {}),
  };
}

// ── fetchTranscriptInPage ───────────────────────────────────────────────────

test('fetch transcript: real get_panel fixture, request shape and params vector', async () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(here, 'fixtures', 'panel-sample.json'), 'utf8'),
  );
  const calls = [];
  const ytcfg = mockYtcfg();
  const fetch = async (url, opts) => {
    calls.push({ url, opts });
    return jsonResponse(fixture);
  };

  await withEnv({ window: { ytcfg }, fetch }, async () => {
    const res = await fetchTranscriptInPage(ID, 'es-419');

    assert.equal(res.ok, true);
    assert.equal(res.language, 'es-419');
    assert.equal(res.segments.length, 23);
    assert.deepEqual(res.segments[0], {
      start: 18,
      text: 'Conocemos bien el amor Tú conoces las reglas, igual que yo',
    });

    assert.equal(calls.length, 1);
    const { url, opts } = calls[0];
    assert.equal(url, '/youtubei/v1/get_panel?prettyPrint=false');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.credentials, 'same-origin');
    assert.equal(opts.headers['Content-Type'], 'application/json');
    assert.equal(opts.headers['X-Youtube-Client-Name'], '1');
    assert.equal(opts.headers['X-Youtube-Client-Version'], VERSION);

    const body = JSON.parse(opts.body);
    assert.equal(body.panelId, 'PAmodern_transcript_view');
    assert.equal(body.params, 'qgkPCgtNcXFXeFpMeldRTRgC');
    assert.equal(body.continuation, undefined);
    assert.equal(body.context.client.hl, 'es-419');
    assert.equal(body.context.client.clientName, 'WEB');
    assert.equal(body.context.client.originalUrl, `https://www.youtube.com/watch?v=${ID}`);
    // The page config must never be mutated.
    assert.equal(ytcfg.data_.INNERTUBE_CONTEXT.client.hl, 'en');
  });
});

test('fetch transcript: protobuf transcript params match known vectors', async () => {
  const sent = [];
  const fetch = async (url, opts) => {
    sent.push(JSON.parse(opts.body));
    return jsonResponse({ content: {} });
  };

  await withEnv({ window: { ytcfg: mockYtcfg() }, fetch }, async () => {
    const a = await fetchTranscriptInPage(ID, 'en');
    assert.deepEqual(a, { ok: false, error: 'NO_TRANSCRIPT' });
    const b = await fetchTranscriptInPage('aircAruvnKk', 'en');
    assert.deepEqual(b, { ok: false, error: 'NO_TRANSCRIPT' });
  });

  assert.equal(sent.length, 2);
  assert.equal(sent[0].params, 'qgkPCgtNcXFXeFpMeldRTRgC');
  assert.equal(sent[1].params, 'qgkPCgthaXJjQXJ1dm5LaxgC');
});

test('fetch transcript: falls back to the default hl when none is passed', async () => {
  let body = null;
  const fetch = async (url, opts) => {
    body = JSON.parse(opts.body);
    return jsonResponse({ content: {} });
  };
  await withEnv({ window: { ytcfg: mockYtcfg({ hl: 'de' }) }, fetch }, async () => {
    await fetchTranscriptInPage(ID);
  });
  assert.equal(body.context.client.hl, 'de');
});

test('fetch transcript: parses every modern segment text shape and clock format', async () => {
  const data = {
    content: {
      panel: {
        a: { transcriptSegmentViewModel: { simpleText: 'Simple', timestamp: '0:05' } },
        b: { transcriptSegmentViewModel: { text: { content: 'From content' }, timestamp: '1:02' } },
        c: {
          transcriptSegmentViewModel: {
            snippet: { runs: [{ text: 'From ' }, { text: 'runs' }] },
            timestamp: '1:02:03',
          },
        },
        d: { transcriptSegmentViewModel: { simpleText: 'Arabic clock', timestamp: '٠:١٨' } },
        e: { transcriptSegmentViewModel: { simpleText: '\u200B  Spaced\u200B  out ', timestamp: '2:00' } },
        f: { transcriptSegmentViewModel: { simpleText: '   ', timestamp: '3:00' } },
      },
    },
  };
  const fetch = async () => jsonResponse(data);

  await withEnv({ window: { ytcfg: mockYtcfg() }, fetch }, async () => {
    const res = await fetchTranscriptInPage(ID, 'en');
    assert.equal(res.ok, true);
    assert.deepEqual(res.segments, [
      { start: 5, text: 'Simple' },
      { start: 62, text: 'From content' },
      { start: 3723, text: 'From runs' },
      { start: 18, text: 'Arabic clock' },
      { start: 120, text: 'Spaced out' },
    ]);
  });
});

test('fetch transcript: supports legacy transcriptSegmentRenderer entries', async () => {
  const data = {
    content: {
      x: {
        transcriptSegmentRenderer: {
          startMs: '65300',
          snippet: { runs: [{ text: 'Hello ' }, { text: 'legacy' }] },
        },
      },
      y: { transcriptSegmentRenderer: { timestamp: '2:05', text: 'Plain legacy' } },
      z: {
        transcriptSegmentRenderer: { startMs: 5000, snippet: { simpleText: 'Simple legacy' } },
      },
    },
  };
  const fetch = async () => jsonResponse(data);

  await withEnv({ window: { ytcfg: mockYtcfg() }, fetch }, async () => {
    const res = await fetchTranscriptInPage(ID, 'en');
    assert.equal(res.ok, true);
    assert.deepEqual(res.segments, [
      { start: 65.3, text: 'Hello legacy' },
      { start: 125, text: 'Plain legacy' },
      { start: 5, text: 'Simple legacy' },
    ]);
  });
});

test('fetch transcript: follows continuation tokens and stops on repeats', async () => {
  const pageOne = {
    content: {
      panel: {
        a: { transcriptSegmentViewModel: { simpleText: 'Page one', timestamp: '0:01' } },
        cont: {
          continuationItemRenderer: {
            continuationEndpoint: { continuationCommand: { token: 'TOKEN_A' } },
          },
        },
      },
    },
  };
  const pageTwo = {
    content: {
      panel: {
        b: { transcriptSegmentViewModel: { simpleText: 'Page two', timestamp: '0:02' } },
        cont: {
          continuationItemRenderer: {
            button: {
              buttonRenderer: {
                command: { continuationCommand: { token: 'TOKEN_A' } },
              },
            },
          },
        },
      },
    },
  };

  const bodies = [];
  let call = 0;
  const fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    call += 1;
    return jsonResponse(call === 1 ? pageOne : pageTwo);
  };

  await withEnv({ window: { ytcfg: mockYtcfg() }, fetch }, async () => {
    const res = await fetchTranscriptInPage(ID, 'ja');
    assert.equal(res.ok, true);
    assert.deepEqual(res.segments, [
      { start: 1, text: 'Page one' },
      { start: 2, text: 'Page two' },
    ]);
  });

  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].panelId, 'PAmodern_transcript_view');
  assert.equal(bodies[1].continuation, 'TOKEN_A');
  assert.equal(bodies[1].panelId, undefined);
  assert.equal(bodies[1].params, undefined);
  assert.equal(bodies[1].context.client.hl, 'ja');
});

test('fetch transcript: HTTP failures are reported with their status', async () => {
  for (const status of [400, 403, 429, 500, 503]) {
    const fetch = async () => ({ ok: false, status, json: async () => ({}) });
    await withEnv({ window: { ytcfg: mockYtcfg() }, fetch }, async () => {
      assert.deepEqual(await fetchTranscriptInPage(ID, 'ckb'), {
        ok: false,
        error: 'HTTP',
        status,
      });
    });
  }
});

test('fetch transcript: network, timeout and malformed responses are distinct', async () => {
  const cases = [
    [async () => { throw new TypeError('Failed to fetch'); }, { ok: false, error: 'NETWORK' }],
    [
      async () => {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
      { ok: false, error: 'TIMEOUT' },
    ],
    [
      async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } }),
      { ok: false, error: 'BAD_RESPONSE' },
    ],
  ];

  for (const [fetch, expected] of cases) {
    await withEnv({ window: { ytcfg: mockYtcfg() }, fetch }, async () => {
      assert.deepEqual(await fetchTranscriptInPage(ID, 'en'), expected);
    });
  }
});

test('fetch transcript: falls back to ytcfg embedded in a fresh watch page', async () => {
  const calls = [];
  const html =
    '<html><script>ytcfg.set({"INNERTUBE_CONTEXT":{"client":{"hl":"en","clientVersion":"2.2025.01.00.00"}},"INNERTUBE_CLIENT_VERSION":"2.2025.01.00.00"});</script></html>';
  const panel = {
    content: { a: { transcriptSegmentViewModel: { simpleText: 'From fallback config', timestamp: '0:02' } } },
  };
  const fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (String(url).startsWith('/watch')) return { ok: true, status: 200, text: async () => html };
    return jsonResponse(panel);
  };

  await withEnv({ window: {}, fetch }, async () => {
    const res = await fetchTranscriptInPage(ID, 'en');
    assert.equal(res.ok, true);
    assert.deepEqual(res.segments, [{ start: 2, text: 'From fallback config' }]);
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `/watch?v=${ID}&hl=en`);
  assert.equal(calls[1].url, '/youtubei/v1/get_panel?prettyPrint=false');
  assert.equal(calls[1].opts.headers['X-Youtube-Client-Version'], '2.2025.01.00.00');
  assert.equal(JSON.parse(calls[1].opts.body).context.client.clientVersion, '2.2025.01.00.00');
});

test('fetch transcript: reports NO_CONFIG when no config can be found at all', async () => {
  const fetch = async () => {
    throw new TypeError('offline');
  };
  await withEnv({ window: {}, fetch }, async () => {
    assert.deepEqual(await fetchTranscriptInPage(ID, 'en'), { ok: false, error: 'NO_CONFIG' });
  });
});

// ── readVideoContext ────────────────────────────────────────────────────────

test('read video context: prefers the live player and its caption tracklist', async () => {
  const response = {
    videoDetails: {
      videoId: ID,
      title: 'Live Title',
      author: 'Author Name',
      lengthSeconds: '654',
      isLive: false,
    },
    playabilityStatus: { status: 'OK' },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { languageCode: 'en', name: { simpleText: 'English' } },
          {
            languageCode: 'de',
            kind: 'asr',
            name: { runs: [{ text: 'German' }, { text: ' (auto-generated)' }] },
          },
          { name: { simpleText: 'No code' } },
        ],
        audioTracks: [
          { defaultCaptionTrackIndex: 0 },
          { defaultCaptionTrackIndex: 1 },
        ],
        defaultAudioTrackIndex: 1,
      },
    },
  };
  const player = { getPlayerResponse: () => response };
  const document = mockDom({ players: { '#movie_player': [player] } });
  let fetched = false;
  const fetch = async () => {
    fetched = true;
    throw new Error('should not fetch');
  };

  await withEnv({ window: { ytcfg: {} }, document, fetch }, async () => {
    const info = await readVideoContext(ID);
    assert.deepEqual(info, {
      title: 'Live Title',
      channel: 'Author Name',
      durationSeconds: 654,
      isLive: false,
      tracks: [
        { code: 'en', isAsr: false, name: 'English' },
        { code: 'de', isAsr: true, name: 'German (auto-generated)' },
      ],
      defaultCaptionLanguage: 'de',
      playability: { status: 'OK' },
    });
  });
  assert.equal(fetched, false);
});

test('read video context: falls back to the server-rendered watch page and DOM metadata', async () => {
  const response = richResponse({
    title: 'Server Title',
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [{ languageCode: 'fr', name: { simpleText: 'Français' } }],
      },
    },
  });
  delete response.videoDetails.author;
  delete response.videoDetails.lengthSeconds;
  delete response.playabilityStatus;

  const document = mockDom({
    title: 'Server Title - YouTube',
    single: {
      'ytd-video-owner-renderer ytd-channel-name a, ytd-video-owner-renderer #channel-name a, #owner #channel-name a': {
        textContent: ' DOM Channel ',
      },
      video: { duration: 125.6 },
    },
  });
  const urls = [];
  const fetch = async (url, opts) => {
    urls.push(url);
    assert.equal(opts.credentials, 'same-origin');
    return { ok: true, status: 200, text: async () => videoHtml(response) };
  };

  await withEnv({ window: {}, document, fetch }, async () => {
    const info = await readVideoContext(ID);
    assert.deepEqual(info, {
      title: 'Server Title',
      channel: 'DOM Channel',
      durationSeconds: 126,
      isLive: false,
      tracks: [{ code: 'fr', isAsr: false, name: 'Français' }],
      defaultCaptionLanguage: null,
      playability: null,
    });
  });
  assert.deepEqual(urls, [`/watch?v=${ID}&hl=en`]);
});

test('read video context: ignores stale player responses for another video', async () => {
  const stale = richResponse({ videoId: 'OTHERVIDEO1', title: 'Stale title' });
  const fresh = richResponse({ title: 'Fresh title' });
  const document = mockDom({
    title: 'Fallback DOM Title - YouTube',
    players: { '#movie_player': [{ getPlayerResponse: () => stale }] },
  });
  const fetch = async () => ({ ok: true, status: 200, text: async () => videoHtml(fresh) });

  await withEnv({ window: { ytInitialPlayerResponse: stale, ytcfg: {} }, document, fetch }, async () => {
    const info = await readVideoContext(ID);
    assert.equal(info.title, 'Fresh title');
    assert.equal(info.channel, 'Author Name');
  });
});

test('read video context: a failed page fetch still yields DOM metadata', async () => {
  const document = mockDom({
    title: 'Still Here - YouTube',
    single: {
      'ytd-watch-metadata h1 yt-formatted-string, #title h1 yt-formatted-string, ytd-reel-video-renderer[is-active] h2': {
        textContent: 'DOM Live Title',
      },
    },
  });

  await withEnv(
    {
      window: {},
      document,
      fetch: async () => {
        throw new Error('offline');
      },
    },
    async () => {
      const info = await readVideoContext(ID);
      assert.equal(info.title, 'DOM Live Title');
      assert.equal(info.channel, '');
      assert.equal(info.durationSeconds, 0);
      assert.equal(info.isLive, false);
      assert.deepEqual(info.tracks, []);
      assert.equal(info.playability, null);
    },
  );
});

test('read video context: live player flags isLive and zeroes the duration', async () => {
  const response = richResponse({ title: 'Live Stream' });
  response.videoDetails.isLive = true;
  response.videoDetails.lengthSeconds = '0';
  const player = { getPlayerResponse: () => response };
  const document = mockDom({ players: { '#movie_player': [player] } });

  await withEnv({ window: {}, document, fetch: undefined }, async () => {
    const info = await readVideoContext(ID);
    assert.equal(info.isLive, true);
    assert.equal(info.durationSeconds, 0);
    assert.deepEqual(info.tracks, []);
    assert.equal(info.defaultCaptionLanguage, null);
  });
});

test('read video context: URL-style /watch fetch is only used when no player exists', async () => {
  const document = mockDom({ title: 'Just a title - YouTube' });
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, text: async () => '<html>no player response here</html>' };
  };

  await withEnv({ window: {}, document, fetch }, async () => {
    const info = await readVideoContext(ID);
    assert.equal(info.title, 'Just a title');
    assert.equal(info.channel, '');
    assert.equal(info.durationSeconds, 0);
    assert.deepEqual(info.tracks, []);
  });
  assert.deepEqual(calls, [`/watch?v=${ID}&hl=en`]);
});

// ── seekVideoInPage ─────────────────────────────────────────────────────────

test('seekVideoInPage seeks only the matching player and validates input', async () => {
  const calls = [];
  const player = (id, mode) => ({
    getPlayerResponse: () => ({ videoDetails: { videoId: id } }),
    seekTo(seconds, allowSeekAhead) {
      calls.push([id, seconds, allowSeekAhead]);
      if (mode === 'throw') throw new Error('not ready');
    },
  });

  let players = [player('OTHERVIDEO1'), player(ID)];
  const document = { querySelectorAll: () => players };

  await withEnv({ document }, async () => {
    assert.equal(seekVideoInPage(ID, 42.5), true);
    assert.deepEqual(calls, [[ID, 42.5, true]]);

    players = [player('OTHERVIDEO1')];
    assert.equal(seekVideoInPage(ID, 10), false);
    assert.equal(calls.length, 1);

    players = [player('OTHERVIDEO1'), player(ID, 'throw')];
    assert.equal(seekVideoInPage(ID, 10), false);

    players = [player(ID)];
    assert.equal(seekVideoInPage(ID, NaN), false);
    assert.equal(seekVideoInPage(ID, -1), false);
    assert.equal(seekVideoInPage(ID, 'nope'), false);
    assert.equal(calls.length, 2);
  });
});

test('seekVideoInPage accepts players without getPlayerResponse', async () => {
  const calls = [];
  const document = {
    querySelectorAll: () => [
      {
        seekTo(seconds, ahead) {
          calls.push([seconds, ahead]);
        },
      },
    ],
  };
  await withEnv({ document }, async () => {
    assert.equal(seekVideoInPage(ID, 7), true);
  });
  assert.deepEqual(calls, [[7, true]]);
});
