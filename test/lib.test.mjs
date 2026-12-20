import test from 'node:test';
import assert from 'node:assert/strict';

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
} from '../src/lib.js';

const ID = 'MqqWxZLzWQM';

test('cleanText strips zero-width characters and collapses whitespace', () => {
  assert.equal(cleanText(' \u200BHello\u2060\uFEFF  world\n! '), 'Hello world !');
  assert.equal(cleanText(null), '');
  assert.equal(cleanText(undefined), '');
  assert.equal(cleanText(42), '42');
});

test('parseVideoId handles every common YouTube URL shape', () => {
  const cases = [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/watch?v=${ID}&list=PL123&t=42s`,
    `https://www.youtube.com/watch?app=desktop&v=${ID}`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}`,
    `https://youtu.be/${ID}?t=18`,
    `https://www.youtu.be/${ID}`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/shorts/${ID}?feature=share`,
    `https://www.youtube.com/live/${ID}?si=abc`,
    `https://www.youtube.com/embed/${ID}?start=5`,
    `https://www.youtube.com/v/${ID}`,
    `HTTP://WWW.YOUTUBE.COM/watch?v=${ID}`,
  ];
  for (const url of cases) assert.equal(parseVideoId(url), ID, url);
});

test('parseVideoId rejects non-video and malformed URLs', () => {
  const rejects = [
    '',
    null,
    undefined,
    'not a url',
    'chrome://extensions',
    'https://www.youtube.com/',
    'https://www.youtube.com/@somechannel',
    'https://www.youtube.com/results?search_query=test',
    'https://www.youtube.com/watch',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=abcdefghijkl',
    'https://www.youtube.com/watch?v=abcdefghij!',
    'https://www.youtube.com/shorts/abc',
    'https://vimeo.com/123456',
    'https://notyoutube.com/watch?v=MqqWxZLzWQM',
    'https://youtube.com.evil.example/watch?v=MqqWxZLzWQM',
    `ftp://www.youtube.com/watch?v=${ID}`,
    `javascript:alert('${ID}')`,
  ];
  for (const url of rejects) assert.equal(parseVideoId(url), null, String(url));
});

test('isYouTubeUrl recognises YouTube hosts only', () => {
  assert.equal(isYouTubeUrl('https://www.youtube.com/'), true);
  assert.equal(isYouTubeUrl('https://youtube.com/feed/subscriptions'), true);
  assert.equal(isYouTubeUrl('https://m.youtube.com/'), true);
  assert.equal(isYouTubeUrl('https://music.youtube.com/'), true);
  assert.equal(isYouTubeUrl('https://youtu.be/abc'), true);
  assert.equal(isYouTubeUrl('https://example.com/'), false);
  assert.equal(isYouTubeUrl('https://notyoutube.com/'), false);
  assert.equal(isYouTubeUrl('about:blank'), false);
  assert.equal(isYouTubeUrl(''), false);
});

test('canonicalWatchUrl builds a clean watch link', () => {
  assert.equal(canonicalWatchUrl(ID), `https://www.youtube.com/watch?v=${ID}`);
});

test('baseLang lowercases and strips region subtags', () => {
  assert.equal(baseLang('es-419'), 'es');
  assert.equal(baseLang('zh-CN'), 'zh');
  assert.equal(baseLang('PT_br'), 'pt');
  assert.equal(baseLang('EN'), 'en');
  assert.equal(baseLang(''), '');
  assert.equal(baseLang(null), '');
});

test('formatClock formats m:ss and h:mm:ss clocks', () => {
  assert.equal(formatClock(0), '0:00');
  assert.equal(formatClock(18), '0:18');
  assert.equal(formatClock(186), '3:06');
  assert.equal(formatClock(3599), '59:59');
  assert.equal(formatClock(3600), '1:00:00');
  assert.equal(formatClock(3723), '1:02:03');
  assert.equal(formatClock(59.9), '0:59');
  assert.equal(formatClock(-5), '0:00');
  assert.equal(formatClock('nope'), '0:00');
  assert.equal(formatClock(18, true), '0:00:18');
  assert.equal(formatClock(3723, true), '1:02:03');
});

test('languageLabel produces friendly English names', () => {
  assert.equal(languageLabel('en'), 'English');
  assert.equal(languageLabel('es-419'), 'Latin American Spanish');
  assert.equal(languageLabel('pt-BR'), 'Brazilian Portuguese');
  assert.equal(languageLabel('zh-CN'), 'Chinese (China)');
  assert.equal(languageLabel('zzz'), 'zzz');
  assert.equal(languageLabel(''), 'Unknown language');
});

test('normalizeTracks dedupes, prefers manual, labels and sorts tracks', () => {
  const tracks = normalizeTracks([
    { code: 'fr', isAsr: true, name: 'French (auto-generated)' },
    { code: 'de', isAsr: false, name: 'Deutsch' },
    { code: 'en', isAsr: true, name: 'English (auto-generated)' },
    { code: 'es', isAsr: false, name: 'Español' },
    { code: 'en', isAsr: false, name: 'English' },
    { code: 'EN', isAsr: true, name: 'English (auto-generated)' },
    { code: 'zzz', isAsr: true, name: 'Zeta (auto-generated)' },
    { code: '', isAsr: false, name: 'Broken' },
    null,
  ]);

  assert.deepEqual(
    tracks.map((t) => [t.code, t.isAsr, t.label]),
    [
      ['en', false, 'English'],
      ['de', false, 'German'],
      ['es', false, 'Spanish'],
      ['fr', true, 'French'],
      ['zzz', true, 'Zeta'],
    ],
  );
});

test('normalizeTracks tolerates empty or missing input', () => {
  assert.deepEqual(normalizeTracks(undefined), []);
  assert.deepEqual(normalizeTracks([]), []);
});

test('rankLanguages puts UI language first, then the original track, then the rest', () => {
  const tracks = [
    { code: 'de', isAsr: false, label: 'German' },
    { code: 'en', isAsr: false, label: 'English' },
    { code: 'es', isAsr: false, label: 'Spanish' },
    { code: 'fr', isAsr: true, label: 'French' },
    { code: 'ja', isAsr: true, label: 'Japanese' },
  ];

  // UI language wins even when it is auto-generated.
  assert.deepEqual(rankLanguages(tracks, 'ja', 'fr-FR'), ['fr', 'ja', 'en', 'de', 'es']);
  // Original language comes before the remaining manual tracks.
  assert.deepEqual(rankLanguages(tracks, 'en', 'de-DE'), ['de', 'en', 'es', 'fr', 'ja']);
  // Without any preference the manual tracks stay first, sorted by label.
  assert.deepEqual(rankLanguages(tracks, null, ''), ['en', 'de', 'es', 'fr', 'ja']);
  // Unknown preferences leave the default order intact.
  assert.deepEqual(rankLanguages(tracks, 'ko', 'ru'), ['en', 'de', 'es', 'fr', 'ja']);
  assert.deepEqual(rankLanguages([], 'en', 'en-US'), []);
});

test('rankLanguages prefers exact region, then base language, before the original', () => {
  const regional = [
    { code: 'de', isAsr: false, label: 'German' },
    { code: 'en', isAsr: false, label: 'English' },
    { code: 'en-GB', isAsr: false, label: 'British English' },
    { code: 'en-US', isAsr: false, label: 'American English' },
  ];

  assert.deepEqual(rankLanguages(regional, 'de', 'en-GB'), ['en-GB', 'en', 'en-US', 'de']);
  assert.deepEqual(rankLanguages(regional, 'en-US', 'fr'), ['en-US', 'en', 'en-GB', 'de']);
  // All tracks in the UI language's base language are preferred over the original.
  assert.deepEqual(rankLanguages(regional, 'de', 'en'), ['en', 'en-US', 'en-GB', 'de']);
});

test('trackLabel resolves labels from the track list', () => {
  const tracks = [
    { code: 'en', isAsr: false, label: 'English' },
    { code: 'es-419', isAsr: true, label: 'Latin American Spanish' },
  ];
  assert.equal(trackLabel(tracks, 'en'), 'English');
  assert.equal(trackLabel(tracks, 'ES-419'), 'Latin American Spanish');
  assert.equal(trackLabel(tracks, 'es-MX'), languageLabel('es-MX'));
  assert.equal(trackLabel(tracks, null), languageLabel(null));
});

test('statsFor counts words, CJK characters and reading time', () => {
  assert.deepEqual(statsFor([]), { words: 0, minutes: 1, cjkDominant: false });
  assert.deepEqual(statsFor([{ text: 'Hello world' }, { text: 'this is a test' }]), {
    words: 6,
    minutes: 1,
    cjkDominant: false,
  });
  assert.deepEqual(statsFor([{ text: 'Hello — world... 123' }]), {
    words: 3,
    minutes: 1,
    cjkDominant: false,
  });

  const words = Array.from({ length: 300 }, () => 'word').join(' ');
  assert.deepEqual(statsFor([{ text: words }]), { words: 300, minutes: 2, cjkDominant: false });

  assert.deepEqual(statsFor([{ text: '你好世界' }]), { words: 4, minutes: 1, cjkDominant: true });
  assert.deepEqual(statsFor([{ text: 'Hello 你好 world' }]), {
    words: 4,
    minutes: 1,
    cjkDominant: true,
  });
  // Null or malformed segments are ignored.
  assert.equal(statsFor([null, { text: 'one two' }, {}]).words, 2);
});

test('formatWordCount uses thousands separators', () => {
  assert.equal(formatWordCount(0), '0');
  assert.equal(formatWordCount(1234), '1,234');
  assert.equal(formatWordCount(1234567), '1,234,567');
});

test('buildTranscript joins clean paragraphs with or without timestamps', () => {
  const segments = [
    { start: 18, text: ' Hello\u200B  world ' },
    { start: 186, text: 'Second   point' },
    { start: 3723, text: 'After an hour' },
    { start: 3800, text: '   ' },
  ];

  assert.equal(
    buildTranscript(segments),
    '[0:18] Hello world\n\n[3:06] Second point\n\n[1:02:03] After an hour',
  );
  assert.equal(
    buildTranscript(segments, { timestamps: false }),
    'Hello world\n\nSecond point\n\nAfter an hour',
  );
  assert.equal(
    buildTranscript(segments, { forceHours: true }).split('\n\n')[0],
    '[0:00:18] Hello world',
  );
  assert.equal(buildTranscript([]), '');
  assert.equal(buildTranscript(undefined), '');
});

test('buildContext prefixes title, channel and URL before the transcript', () => {
  const segments = [
    { start: 18, text: 'Hello' },
    { start: 75, text: 'World' },
  ];
  const text = buildContext({
    title: '  My Video\u200B ',
    channel: 'Creator  Name',
    url: canonicalWatchUrl(ID),
    segments,
  });

  assert.equal(
    text,
    [
      'Video: My Video',
      'Channel: Creator Name',
      `URL: https://www.youtube.com/watch?v=${ID}`,
      '',
      'Transcript:',
      '[0:18] Hello',
      '',
      '[1:15] World',
    ].join('\n'),
  );

  const minimal = buildContext({
    title: '',
    channel: '   ',
    url: canonicalWatchUrl(ID),
    segments: [{ start: 5, text: 'Plain' }],
    timestamps: false,
  });
  assert.equal(
    minimal,
    `Video: Untitled video\nURL: https://www.youtube.com/watch?v=${ID}\n\nTranscript:\nPlain`,
  );
});
