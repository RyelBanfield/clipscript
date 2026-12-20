import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as lib from '../src/lib.js';
import * as pageFns from '../src/page-fns.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const manifest = JSON.parse(read('manifest.json'));
const html = read('popup.html');
const css = read('popup.css');
const js = read('popup.js');

test('manifest: minimal MV3 extension with no host permissions or background worker', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.0.0');
  assert.ok(manifest.name.length > 0 && manifest.name.length <= 75);
  assert.ok(manifest.description.length > 0 && manifest.description.length <= 132);
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.background, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.equal(manifest.action.default_title.length > 0, true);
  assert.equal(manifest.minimum_chrome_version, '102');
});

test('manifest: every referenced popup and icon file exists with the right size', () => {
  assert.ok(fs.existsSync(path.join(root, manifest.action.default_popup)));

  const iconEntries = new Map([
    ...Object.entries(manifest.icons),
    ...Object.entries(manifest.action.default_icon),
  ]);
  for (const size of ['16', '32', '48', '128']) {
    assert.ok(iconEntries.has(size), `missing ${size} icon entry`);
  }
  for (const [size, rel] of iconEntries) {
    const file = path.join(root, rel);
    assert.ok(fs.existsSync(file), `missing icon file ${rel}`);
    const png = fs.readFileSync(file);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${rel} is a PNG`);
    assert.equal(png.readUInt32BE(16), Number(size), `${rel} width`);
    assert.equal(png.readUInt32BE(20), Number(size), `${rel} height`);
  }
});

test('popup.html: self-contained, no inline scripts or event handlers', () => {
  assert.match(html, /<script type="module" src="popup\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="popup\.css" \/>/);
  // No inline <script> blocks and no inline on* handlers.
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i.test(html), false);
  assert.equal(/\son[a-z]+\s*=\s*["']/i.test(html), false);
  // No remote assets (thumbnails are loaded dynamically by popup.js only).
  assert.equal(/<(?:script|link|img)[^>]+(?:src|href)\s*=\s*["']https?:/i.test(html), false);
  assert.equal(/@import|url\(\s*["']?https?:/i.test(css), false);
});

test('popup.js: every element id it looks up exists in popup.html', () => {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const lookups = [...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(lookups.length > 30, 'expected popup.js to look up the DOM');
  for (const id of lookups) assert.ok(ids.has(id), `popup.html is missing #${id}`);
});

test('popup.html: every SVG sprite reference resolves to a symbol', () => {
  const spriteIds = new Set([...html.matchAll(/<(?:symbol|linearGradient)\s+id="([^"]+)"/g)].map((m) => m[1]));
  const refs = new Set();
  for (const m of html.matchAll(/href="#([^"]+)"/g)) refs.add(m[1]);
  for (const m of html.matchAll(/url\(#([^)]+)\)/g)) refs.add(m[1]);
  for (const m of js.matchAll(/\b(i-[a-z0-9-]+)\b/g)) refs.add(m[1]);
  for (const ref of refs) assert.ok(spriteIds.has(ref), `unresolved SVG reference #${ref}`);
});

test('popup.js: imports only names that the modules actually export', async () => {
  const imports = [...js.matchAll(/import\s*\{([^}]+)\}\s*from\s*'\.\/src\/(lib|page-fns)\.js';/gs)];
  assert.equal(imports.length, 2);
  const available = { lib, 'page-fns': pageFns };
  for (const [, names, moduleName] of imports) {
    for (const name of names.split(',').map((s) => s.trim()).filter(Boolean)) {
      assert.ok(name in available[moduleName], `src/${moduleName}.js does not export ${name}`);
    }
  }
});

test('page-fns: injected functions serialise cleanly for executeScript', () => {
  for (const [name, fn] of Object.entries(pageFns)) {
    assert.equal(typeof fn, 'function');
    assert.equal(/\bimport\b|\brequire\b/.test(fn.toString()), false, `${name} must not use imports`);
    // Round-trips through source text the same way Chrome's executeScript serialises it.
    const rebuilt = new Function(`return (${fn.toString()})`)();
    assert.equal(typeof rebuilt, 'function');
    assert.equal(rebuilt.name, name);
  }
  // The exact three functions the popup injects are exported.
  assert.deepEqual(Object.keys(pageFns).sort(), [
    'fetchTranscriptInPage',
    'readVideoContext',
    'seekVideoInPage',
  ]);
});

test('lib: expected public helpers are exported', () => {
  assert.deepEqual(Object.keys(lib).sort(), [
    'baseLang',
    'buildContext',
    'buildTranscript',
    'canonicalWatchUrl',
    'cleanText',
    'formatClock',
    'formatWordCount',
    'isYouTubeUrl',
    'languageLabel',
    'normalizeTracks',
    'parseVideoId',
    'rankLanguages',
    'statsFor',
    'trackLabel',
  ]);
});

test('package: no runtime dependencies are required by the extension itself', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.dependencies, undefined);
  assert.ok(pkg.devDependencies['puppeteer-core']);
  assert.equal(pkg.type, 'module');
});
