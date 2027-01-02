#!/usr/bin/env node
/**
 * Tests für die Installations-Website (docs/ + ios/make_site.py):
 *  - baut die Seite mit einer Test-IPA in einen temporären Ordner
 *  - prüft altstore.json (Pflichtfelder, Größe = IPA, Download-URLs, Datenschutztexte)
 *  - prüft, dass die Deep-Links (AltStore Classic / SideStore) und die Quell-URL
 *    korrekt URL-codiert in docs/index.html stehen
 *  - prüft die Website in Headless-Chrome (Desktop + iPhone-Emulation):
 *      * keine horizontalen Überläufe, keine JS-Fehler
 *      * Metadaten (Version, Größe) werden aus altstore.json geladen
 *      * AltStore-Buttons zeigen auf dem Desktop einen Hinweis-Toast
 *      * direkter IPA-Link führt auf eine vorhandene, gültige IPA
 *
 * Aufruf:  node tests/site-tests.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON = process.env.PYTHON || 'python';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE_URL = 'https://julianbauer623-droid.github.io/venoratuning';
const SOURCE_URL = BASE_URL + '/altstore.json';
const IPA_URL = BASE_URL + '/VenoraTuning.ipa';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'venora-site-test-'));
const OUT = path.join(TMP, 'site');
const PORT = Number(process.env.SITE_TEST_PORT || 4193);
const CDP_PORT = Number(process.env.SITE_TEST_CDP_PORT || 9443);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n    ${String(err && err.message ? err.message : err).split('\n').join('\n    ')}`);
  }
}

// ---------------------------------------------------------------------------
// Minimale gültige Test-IPA (ZIP mit Payload/VenoraTuning.app/…)
// ---------------------------------------------------------------------------

function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeStoredZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, end]);
}

function makeTestIpa(file) {
  const big = Buffer.alloc(140_000, 0x41); // > 100 KB, damit make_site.py die Größe akzeptiert
  const ipa = makeStoredZip([
    { name: 'Payload/VenoraTuning.app/VenoraTuning', data: Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]) },
    { name: 'Payload/VenoraTuning.app/Info.plist', data: Buffer.from('<plist/>') },
    { name: 'Payload/VenoraTuning.app/web/js/app.bundle.js', data: big },
    { name: 'Payload/VenoraTuning.app/web/index.html', data: Buffer.from('<!doctype html>') },
  ]);
  fs.writeFileSync(file, ipa);
  return ipa.length;
}

// ---------------------------------------------------------------------------
// CDP-Client (Node 22+ WebSocket)
// ---------------------------------------------------------------------------

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP-WebSocket-Fehler')), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else p.resolve(msg.result || {});
        return;
      }
      for (const fn of this.listeners) fn(msg);
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(fn) {
    this.listeners.push(fn);
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('JS-Fehler: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result ? r.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitFor(fn, timeout = 12000, label = 'Bedingung') {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(120);
  }
  throw new Error(`Timeout: ${label} (${last})`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

console.log('\n[Site] Installations-Website (docs/ + make_site.py)');
const ipaPath = path.join(TMP, 'VenoraTuning.ipa');
const ipaSize = makeTestIpa(ipaPath);

const build = spawnSync(PYTHON, [
  'ios/make_site.py', '--ipa', ipaPath, '--docs', 'docs', '--out', OUT, '--date', '2026-12-30T01:02:03Z',
], { cwd: ROOT, encoding: 'utf8' });
console.log(build.stdout.trim().split('\n').map((l) => '    ' + l).join('\n'));
if (build.status !== 0) console.log(build.stderr);

await test('make_site.py baut die Seite erfolgreich', () => {
  assert.equal(build.status, 0, build.stderr || 'Exitcode != 0');
});

let source = null;
await test('altstore.json ist gültiges JSON mit Pflichtfeldern', () => {
  source = JSON.parse(fs.readFileSync(path.join(OUT, 'altstore.json'), 'utf8'));
  assert.equal(source.name, 'VenoraTuning');
  assert.equal(source.website, BASE_URL + '/');
  assert.ok(source.iconURL.startsWith('https://') && source.headerURL.startsWith('https://'));
  assert.deepEqual(source.featuredApps, ['org.venoratuning.app']);
  assert.ok(Array.isArray(source.apps) && source.apps.length === 1);
  assert.ok(Array.isArray(source.news));
  const app = source.apps[0];
  assert.equal(app.bundleIdentifier, 'org.venoratuning.app');
  assert.equal(app.developerName, 'VenoraTuning');
  assert.equal(app.category, 'utilities');
  assert.ok(app.localizedDescription.length > 60);
  assert.ok(!('marketplaceID' in app), 'keine PAL-marketplaceID (AltStore Classic)');
  assert.ok(Array.isArray(app.screenshots));
});

await test('Versionseintrag passt zu Info.plist und zur IPA', () => {
  const app = source.apps[0];
  const v = app.versions[0];
  assert.equal(app.versions.length, 1);
  assert.equal(v.version, '1.3.1');
  assert.equal(v.buildVersion, '5');
  assert.equal(v.minOSVersion, '15.0');
  assert.equal(v.date, '2026-12-30T01:02:03Z');
  assert.equal(v.size, ipaSize, 'size muss exakt die IPA-Größe sein');
  assert.equal(v.size, fs.statSync(path.join(OUT, 'VenoraTuning.ipa')).size);
  assert.equal(v.downloadURL, IPA_URL);
  assert.ok(!/AltsStore|TODO|XXX/.test(JSON.stringify(source)));
});

await test('Datenschutztexte stammen aus Info.plist (Bluetooth)', () => {
  const privacy = source.apps[0].appPermissions.privacy;
  assert.ok(privacy.NSBluetoothAlwaysUsageDescription.includes('Bluetooth'));
  assert.ok(privacy.NSBluetoothPeripheralUsageDescription.includes('Bluetooth'));
  assert.deepEqual(source.apps[0].appPermissions.entitlements, []);
});

await test('Website verlinkt IPA, Quelle und Deep-Links korrekt', () => {
  const html = fs.readFileSync(path.join(OUT, 'index.html'), 'utf8');
  assert.ok(html.includes('href="VenoraTuning.ipa"'), 'direkter IPA-Link');
  assert.ok(html.includes('href="altstore.json"'), 'Quell-Datei verlinkt');
  assert.ok(html.includes(SOURCE_URL), 'sichtbare Quell-URL');
  assert.ok(html.includes('altstore-classic://source?url=' + encodeURIComponent(SOURCE_URL)));
  assert.ok(html.includes('altstore-classic://install?url=' + encodeURIComponent(IPA_URL)));
  assert.ok(html.includes('sidestore://source?url=' + encodeURIComponent(SOURCE_URL)));
  assert.ok(html.includes('AltServer could not be found'), 'Hinweis für AltServer-Fehler');
  assert.ok(html.includes('marketplaceID') && html.includes('AltStore&nbsp;PAL'), 'Hinweis für AltStore-PAL-Fehler');
  assert.ok(html.includes('Remote AltServer') && html.includes('LocalDevVPN'), 'Hinweis auf Remote-AltServer-Weg ohne PC');
  assert.ok(html.includes('Privatgelände') && html.includes('ABE'), 'Rechtshinweis');
  assert.ok(fs.readFileSync(path.join(OUT, 'VenoraTuning.ipa')).equals(fs.readFileSync(ipaPath)), 'IPA im Pages-Ordner identisch');
});

await test('Pflichtdateien und UTF-8-Inhalte sind vorhanden', () => {
  for (const rel of ['index.html', 'style.css', 'app.js', 'altstore.json', 'VenoraTuning.ipa', 'header.png',
    'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', '.nojekyll']) {
    assert.ok(fs.existsSync(path.join(OUT, rel)), `fehlt: ${rel}`);
  }
  const raw = fs.readFileSync(path.join(OUT, 'altstore.json'), 'utf8');
  assert.ok(raw.includes('für') && raw.includes('–'), 'Umlaute korrekt UTF-8-kodiert');
  const css = fs.readFileSync(path.join(OUT, 'style.css'), 'utf8');
  assert.ok(css.includes('@media (max-width: 720px)'));
});

await test('html.escape / Sonderzeichen: Deep-Links sind URL-codiert', () => {
  const html = fs.readFileSync(path.join(OUT, 'index.html'), 'utf8');
  assert.ok(!/altstore-classic:\/\/[^"]*\?url=https:\/\//.test(html), 'URL-Parameter darf nicht unkodiert sein');
  const encodes = [...html.matchAll(/altstore-classic:\/\/install\?url=([^"]+)/g)].map((m) => m[1]);
  assert.ok(encodes.length >= 1 && encodes.every((e) => e === encodeURIComponent(IPA_URL)));
  for (const token of ['__SOURCE_URL__', '__SOURCE_URL_ENC__', '__IPA_URL_ENC__']) {
    assert.ok(!html.includes(token), `Platzhalter ${token} muss ersetzt sein`);
  }
});

await test('Server-Variante: --base-url ersetzt alle Links auf venoratuning.duckdns.org/ios', () => {
  const out2 = path.join(TMP, 'site-server');
  const base = 'https://venoratuning.duckdns.org/ios';
  const r = spawnSync(PYTHON, [
    'ios/make_site.py', '--ipa', ipaPath, '--docs', 'docs', '--out', out2,
    '--base-url', base, '--date', '2026-12-30T01:02:03Z',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const src = JSON.parse(fs.readFileSync(path.join(out2, 'altstore.json'), 'utf8'));
  assert.equal(src.website, base + '/');
  assert.equal(src.iconURL, base + '/icon-512.png');
  assert.equal(src.headerURL, base + '/header.png');
  const v = src.apps[0].versions[0];
  assert.equal(v.downloadURL, base + '/VenoraTuning.ipa');
  assert.equal(v.size, ipaSize);
  const html = fs.readFileSync(path.join(out2, 'index.html'), 'utf8');
  const serverSource = base + '/altstore.json';
  const serverIpa = base + '/VenoraTuning.ipa';
  assert.ok(html.includes('href="altstore-classic://source?url=' + encodeURIComponent(serverSource) + '"'));
  assert.ok(html.includes('href="altstore-classic://install?url=' + encodeURIComponent(serverIpa) + '"'));
  assert.ok(html.includes('href="sidestore://source?url=' + encodeURIComponent(serverSource) + '"'));
  assert.ok(html.includes('data-copy="' + serverSource + '"'));
  assert.ok(html.includes('>' + serverSource + '</code>'));
  assert.ok(!html.includes('julianbauer623-droid.github.io'), 'keine GitHub-Pages-URLs in der Server-Variante');
  for (const token of ['__SOURCE_URL__', '__SOURCE_URL_ENC__', '__IPA_URL_ENC__']) {
    assert.ok(!html.includes(token), `Platzhalter ${token} muss ersetzt sein`);
  }
});

await test('make_site.py lehnt http:// als Basis-URL ab (AltStore braucht HTTPS)', () => {
  const r = spawnSync(PYTHON, [
    'ios/make_site.py', '--ipa', ipaPath, '--docs', 'docs', '--out', path.join(TMP, 'bad'),
    '--base-url', 'http://venoratuning.duckdns.org/ios',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes('https://'));
});

// ---------------------------------------------------------------------------
// Browser-Prüfung
// ---------------------------------------------------------------------------

let server = null;
let chrome = null;
let cdp = null;
try {
  server = spawn(PYTHON, ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', OUT], { stdio: 'ignore' });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/index.html`)).ok, 8000, 'Testserver');

  const userDir = path.join(TMP, 'chrome');
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDir}`, 'about:blank',
  ], { stdio: 'ignore' });

  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    return list.find((t) => t.type === 'page');
  }, 10000, 'Chrome DevTools');

  cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  // Headless-Chrome hat kein fokussiertes Fenster und verweigert sonst den Clipboard-Zugriff.
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await cdp.send('Page.bringToFront').catch(() => {});
  await cdp.send('Browser.grantPermissions', {
    origin: `http://127.0.0.1:${PORT}`,
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  }).catch(() => {});
  const errors = [];
  cdp.on((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.text || 'exception');
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
    }
  });

  async function loadSite(mobile) {
    await cdp.send('Emulation.setDeviceMetricsOverride', mobile
      ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }
      : { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: mobile
        ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1'
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await waitFor(() => cdp.eval('document.readyState === "complete" && !!document.getElementById("metaSize")'), 10000, 'Seite geladen');
    await waitFor(() => cdp.eval('document.getElementById("metaSize").textContent !== "–"'), 6000, 'Metadaten aus altstore.json');
  }

  await test('Metadaten werden aus altstore.json geladen', async () => {
    await loadSite(true);
    const meta = JSON.parse(await cdp.eval(`JSON.stringify({
      version: document.getElementById('metaVersion').textContent,
      size: document.getElementById('metaSize').textContent,
      minOS: document.getElementById('metaMinOS').textContent,
      date: document.getElementById('metaDate').textContent,
      badge: document.getElementById('sizeBadge').textContent,
      pill: document.getElementById('versionPill').textContent,
      foot: document.getElementById('footVersion').textContent
    })`));
    const kb = Math.round(ipaSize / 1024) + ' KB';
    assert.equal(meta.version, '1.3.1 (Build 5)');
    assert.equal(meta.size, kb);
    assert.equal(meta.minOS, '15.0');
    assert.equal(meta.date, '30.12.2026');
    assert.equal(meta.pill, 'v1.3.1');
    assert.equal(meta.foot, 'Version 1.3.1');
    assert.ok(meta.badge.includes(kb), 'Größe im Download-Button');
  });

  await test('iPhone-Layout (390 px): kein horizontales Überlaufen', async () => {
    const m = JSON.parse(await cdp.eval(`JSON.stringify({
      iw: innerWidth, sw: document.documentElement.scrollWidth,
      bad: [...document.querySelectorAll('body *')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > innerWidth + 1 && getComputedStyle(el).position !== 'fixed';
      }).map((el) => el.tagName + '.' + el.className).slice(0, 5)
    })`));
    assert.equal(m.iw, 390);
    assert.ok(m.sw <= 390, `scrollWidth ${m.sw} > 390`);
    assert.deepEqual(m.bad, []);
  });

  await test('Deep-Links sind auf dem iPhone antippbar (href bleibt erhalten)', async () => {
    const hrefs = JSON.parse(await cdp.eval(`JSON.stringify([...document.querySelectorAll('a[data-altstore]')].map((a) => a.getAttribute('href')))`));
    assert.ok(hrefs.includes('altstore-classic://source?url=' + encodeURIComponent(SOURCE_URL)));
    assert.ok(hrefs.includes('altstore-classic://install?url=' + encodeURIComponent(IPA_URL)));
    assert.ok(hrefs.includes('sidestore://source?url=' + encodeURIComponent(SOURCE_URL)));
  });

  await test('Direkter IPA-Download liefert die echte IPA', async () => {
    const resp = await fetch(`http://127.0.0.1:${PORT}/VenoraTuning.ipa`);
    assert.equal(resp.status, 200);
    const buf = Buffer.from(await resp.arrayBuffer());
    assert.equal(buf.length, ipaSize);
    assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK');
  });

  await test('Desktop: AltStore-Button zeigt Hinweis statt Fehlernavigation', async () => {
    await loadSite(false);
    await cdp.eval(`document.getElementById('openAltStore').click()`);
    await sleep(150);
    const toast = await cdp.eval(`document.getElementById('toast').textContent`);
    assert.ok(toast.includes('iPhone'), 'Toast erklärt den iPhone-Hinweis');
    assert.ok(await cdp.eval(`!document.getElementById('toast').hidden`));
    await cdp.eval(`document.getElementById('installDirect').click()`);
    await sleep(100);
    assert.ok((await cdp.eval(`document.getElementById('toast').textContent`)).includes('iPhone'));
  });

  await test('Desktop: Quell-URL lässt sich kopieren (Button-Feedback)', async () => {
    // Echter Nutzer-Klick (userGesture), sonst verweigert Chrome den Clipboard-Zugriff.
    await cdp.send('Runtime.evaluate', {
      expression: `document.querySelector('[data-copy]').click()`,
      userGesture: true,
    });
    await sleep(300);
    const label = await cdp.eval(`document.querySelector('[data-copy]').textContent`);
    assert.ok(label.includes('Kopiert'), `Button-Text: ${label}`);
    assert.ok((await cdp.eval(`document.getElementById('toast').textContent`)).includes('kopiert'));
  });

  await test('Keine JavaScript-Fehler auf der Seite', () => {
    assert.deepEqual(errors, []);
  });

  await test('Desktop-Layout (1280 px): kein horizontales Überlaufen', async () => {
    const m = JSON.parse(await cdp.eval(`JSON.stringify({ iw: innerWidth, sw: document.documentElement.scrollWidth })`));
    assert.ok(m.sw <= m.iw, `scrollWidth ${m.sw} > ${m.iw}`);
  });
} catch (err) {
  failed += 1;
  console.log(`  ✗ Browser-Prüfung abgebrochen: ${err.message}`);
} finally {
  if (cdp) cdp.close();
  if (chrome) chrome.kill();
  if (server) server.kill();
  await sleep(250);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log(`\nSite-Tests: ${passed}/${passed + failed} bestanden${failed ? `, ${failed} FEHLGESCHLAGEN` : ''}`);
process.exit(failed ? 1 : 0);
