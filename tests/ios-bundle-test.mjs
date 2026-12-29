#!/usr/bin/env node
/**
 * Test des iOS-Bundles unter echten file://-Bedingungen (Headless-Chrome + CDP):
 *   - `python ios/bundle_web.py` baut `ios/web/` (klassisches `js/app.bundle.js`, kein `type="module"`)
 *   - Chrome lädt `ios/web/index.html` direkt per file://-URL (so wie WKWebView mit loadFileURL)
 *   - injiziert werden `window.__VENORA_IOSAPP__ = true` + der bestehende Mock-Roller
 *   - geprüft: App-Modus-Banner, Verbindung (Encryption2 Gen3 über die Brücke, Schlüssel = GATT-Name),
 *     Sport 32 km/h mit Readback, keine Konsolenfehler/CSP-Verstöße, keine Modul-Reste.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PYTHON = process.env.PYTHON || 'python';
const CDP_PORT = 9339;
const WEB_DIR = path.join(ROOT, 'ios', 'web');
const INDEX = path.join(WEB_DIR, 'index.html');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(cond, label) {
  if (!cond) throw new Error(`Assertion fehlgeschlagen: ${label}`);
  passed++;
  console.log(`  ✓ ${label}`);
}
function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(`Assertion fehlgeschlagen: ${label} – erwartet ${JSON.stringify(expected)}, erhalten ${JSON.stringify(actual)}`);
  passed++;
  console.log(`  ✓ ${label}`);
}

function toClassic(src) {
  return src
    .replace(/^import\s[^;]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+\{[^}]*\};?\s*$/gm, '')
    .replace(/^export\s+(?=(async\s+)?(function|class|const|let|var)\b)/gm, '');
}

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
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg);
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(fn) {
    this.listeners.push(fn);
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* egal */
    }
  }
}

async function fetchJson(url, tries = 60) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch (e) {
      lastErr = e;
    }
    await sleep(150);
  }
  throw new Error(`CDP nicht erreichbar (${url}): ${lastErr && lastErr.message}`);
}

function buildInjection() {
  const crypto = toClassic(fs.readFileSync(path.join(ROOT, 'js', 'crypto.js'), 'utf8'));
  const protocol = toClassic(fs.readFileSync(path.join(ROOT, 'js', 'protocol.js'), 'utf8'));
  const mock = fs.readFileSync(path.join(ROOT, 'tests', 'mock-ble-runtime.js'), 'utf8');
  const leftovers = [crypto, protocol].filter((s) => /^\s*(import|export)\s/m.test(s));
  if (leftovers.length) throw new Error('toClassic: import/export im injizierten Skript übrig');
  return `${crypto}\n;\n${protocol}\n;\n${mock}\n;(function () {
  installVenoraMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    gattName: '1TEG2612A00777',
    serial: '1TEG2612A00777',
    mode: 2,
  });
  window.__VENORA_IOSAPP__ = true;
})();`;
}

// ---------------------------------------------------------------------------
// 1. Bundle bauen + statisch prüfen
// ---------------------------------------------------------------------------
console.log('\n[iOS-Bundle] 1. Bundle bauen und statisch prüfen');
const build = spawnSync(PYTHON, [path.join(ROOT, 'ios', 'bundle_web.py')], { cwd: ROOT, encoding: 'utf8' });
if (build.status !== 0) {
  console.error(build.stdout, build.stderr);
  throw new Error('ios/bundle_web.py fehlgeschlagen');
}
ok(fs.existsSync(INDEX), 'ios/web/index.html existiert');
const html = fs.readFileSync(INDEX, 'utf8');
ok(!/type=["']module["']/.test(html), 'kein type="module" im iOS-index.html (WKWebView file://)');
ok(html.includes('<script src="js/app.bundle.js"></script>'), 'klassisches Bundle eingebunden');
ok(!html.includes('src="js/app.js"'), 'kein Verweis auf js/app.js');
ok(!/rel=["']manifest["']/.test(html), 'kein Web-App-Manifest im iOS-index.html (file://-CORS)');
const bundle = fs.readFileSync(path.join(WEB_DIR, 'js', 'app.bundle.js'), 'utf8');
ok(bundle.length > 100000, `Bundle-Größe plausibel (${bundle.length} Zeichen)`);
ok(!/^\s*(import|export)\s/m.test(bundle), 'keine import/export-Reste im Bundle');
ok(!fs.existsSync(path.join(WEB_DIR, 'js', 'app.js')), 'keine ungebündelten Module in ios/web/js');
for (const rel of ['css/style.css', 'assets/icon-192.png', 'js/app.bundle.js', 'offline.html']) {
  ok(fs.existsSync(path.join(WEB_DIR, rel)), `Datei im Bundle: ${rel}`);
}

// ---------------------------------------------------------------------------
// 2. Chrome + CDP
// ---------------------------------------------------------------------------
const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'venora-iosbundle-'));
const chromeProc = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${chromeProfile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--hide-scrollbars',
    '--mute-audio',
    '--window-size=430,932',
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
let cdp = null;
let exitCode = 0;
try {
  const version = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
  cdp = new CDP(version.webSocketDebuggerUrl);
  await cdp.open();

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const S = (method, params) => cdp.send(method, params, sessionId);
  const consoleErrors = [];
  cdp.on((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      consoleErrors.push(`exception: ${(d.exception && d.exception.description) || d.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(`console.error: ${msg.params.args.map((a) => a.value || a.description || '').join(' ')}`);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      consoleErrors.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
    }
  });
  await S('Page.enable');
  await S('Runtime.enable');
  await S('Log.enable');
  await S('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true, screenWidth: 430, screenHeight: 932 });

  const ev = async (expression) => {
    const r = await S('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`JS-Fehler: ${(d.exception && d.exception.description) || d.text}`);
    }
    return r.result ? r.result.value : undefined;
  };
  const waitFor = async (expression, { timeout = 15000, label = expression } = {}) => {
    const start = Date.now();
    for (;;) {
      try {
        if (await ev(`Boolean(${expression})`)) return true;
      } catch {
        /* Seite evtl. noch am Laden */
      }
      if (Date.now() - start > timeout) {
        const diag = await ev(`JSON.stringify({ href: location.href, ready: window.__venoraReady, app: typeof window.__VENORA_APP__, mock: typeof window.__VENORA_MOCK__, bt: typeof window.__VENORA_BLUETOOTH__ })`).catch((e) => String(e));
        throw new Error(`waitFor-Timeout (${label}) – Zustand: ${diag}\n  Konsole: ${consoleErrors.slice(-4).join(' | ')}`);
      }
      await sleep(80);
    }
  };
  const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim()`);
  const isHidden = (sel) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return !el || el.hidden || getComputedStyle(el).display === 'none'; })()`);
  const click = async (sel) => {
    const done = await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'fehlt'; if (el.disabled) return 'deaktiviert'; el.click(); return 'ok'; })()`);
    if (done !== 'ok') throw new Error(`Klick auf ${sel} nicht möglich: ${done}`);
  };

  await S('Page.addScriptToEvaluateOnNewDocument', { source: buildInjection() });

  // -------------------------------------------------------------------------
  // 3. file://-Seite laden und App-Modus prüfen
  // -------------------------------------------------------------------------
  console.log('\n[iOS-Bundle] 2. Seite per file:// laden');
  const fileUrl = pathToFileURL(INDEX).href;
  ok(fileUrl.startsWith('file:///'), `file://-URL (${fileUrl})`);
  await S('Page.navigate', { url: fileUrl });
  await waitFor(`window.__venoraReady === true && typeof window.__VENORA_APP__ === 'object'`, { timeout: 15000, label: 'Bundle geladen (file://)' });
  eq(await ev(`location.protocol`), 'file:', 'Protokoll file:');
  ok((await ev(`document.querySelector('#logView').textContent`)).includes('Native iOS-App erkannt'), 'Log meldet native App');
  ok((await isHidden('#envBanner')) === true, 'kein Umgebungsbanner (App-Modus)');
  ok((await isHidden('#bluefyHint')) === true, 'kein Bluefy-QR-Hinweis');
  ok((await isHidden('#bluefyOpenTop')) === true, 'kein Bluefy-Button');
  eq(await ev(`document.querySelector('#btnConnect').disabled`), false, 'Verbinden-Knopf aktiv');
  ok((await ev(`document.querySelector('#connectOpts')?.open`)) === true, 'Optionen „Seriennummer & Pairing-Passwort“ sichtbar');
  ok((await ev(`(() => { const s = getComputedStyle(document.querySelector('#connectCard')); return s.display !== 'none' && document.querySelector('#connectCard').getBoundingClientRect().width > 300; })()`)), 'CSS geladen (Karte sichtbar)');
  ok((await ev(`(() => { const s = getComputedStyle(document.querySelector('#app')); return s.display !== 'none'; })()`)), 'App-Container sichtbar');
  ok((await ev(`document.querySelectorAll('.card').length >= 6`)), 'alle Karten im Bundle-HTML vorhanden');

  // -------------------------------------------------------------------------
  // 4. Verbinden + Sport 32 wie in der App (Encryption2 Gen3, Schlüssel = GATT-Name)
  // -------------------------------------------------------------------------
  console.log('\n[iOS-Bundle] 3. Verbinden, Pairing, Sport 32 über das gebündelte Bundle');
  await click('#btnConnect');
  await waitFor(`!document.querySelector('#pairOverlay').hidden`, { timeout: 10000, label: 'Pairing-Overlay' });
  ok((await text('#pairSerial')).includes('SN 1TEG2612A00777'), 'Pairing-Overlay zeigt Seriennummer');
  await sleep(320);
  eq(await ev(`window.__VENORA_MOCK__.pressPowerButton()`), true, 'Power-Knopf bestätigt Pairing');
  await waitFor(`window.__VENORA_APP__.state.connected === true && !document.querySelector('#dashCard').hidden`, { timeout: 15000, label: 'verbunden' });
  ok((await text('#ciProto')).includes('Encryption2'), `Protokollinfo (${await text('#ciProto')})`);
  eq(await text('#ciName'), '1TEG2612A00777', 'Schlüssel = GATT-Name (Seriennummer)');
  ok((await text('#ciKey')).includes('GATT-Name (0x2A00)'), `Schlüsselquelle (${await text('#ciKey')})`);
  eq(await text('#ciSerial'), '1TEG2612A00777', 'Seriennummer gelesen');
  eq(await text('#ciEndpoint'), 'nb', 'Endpoint Ninebot-Custom-Service');
  await waitFor(`(document.querySelector('#tMode')?.textContent || '').trim() === 'S'`, { timeout: 15000, label: 'Telemetrie geladen' });
  eq(await text('#tMode'), 'S', 'Sportmodus aktiv');
  eq(await text('#tSLimit'), '25 km/h', 'S-Limit vorher 25 km/h');
  await ev(`document.querySelector('#actionsCard').scrollIntoView({ block: 'start' }); window.scrollBy(0, -10)`);
  await sleep(200);
  await click('#btnSport32');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 30000, label: 'Sport 32 bestätigt' });
  ok((await text('#actionResult')).includes('32 km/h im Sport-Modus gesetzt & bestätigt'), 'Erfolgstext mit Readback');
  const snap = await ev(`JSON.stringify(window.__VENORA_MOCK__.snapshot())`).then((s) => JSON.parse(s));
  eq(snap.regs[0x64], 320, 'Register 0x64 = 320');
  eq(snap.regs[0x6f], 320, 'Register 0x6F = 320');
  eq(snap.regs[0x94], 320, 'Register 0x94 = 320');
  eq(snap.v2Phase, 'ready', 'V2-Sitzung authentifiziert');
  await waitFor(`document.querySelector('#tSLimit').textContent.trim() === '32 km/h'`, { timeout: 15000, label: 'Kachel S-Limit = 32 km/h' });
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false`, { timeout: 10000, label: 'getrennt' });

  // -------------------------------------------------------------------------
  // 5. Konsolen-Hygiene
  // -------------------------------------------------------------------------
  await sleep(250);
  eq(consoleErrors.length, 0, `keine Exceptions/console.error/Log-Fehler (${consoleErrors.slice(0, 3).join(' | ')})`);
  console.log(`\n✅ iOS-Bundle unter file:// bestanden (${passed} Prüfungen).`);
} catch (e) {
  exitCode = 1;
  console.error(`\n❌ iOS-Bundle-Test FEHLGESCHLAGEN: ${e && e.message ? e.message : e}`);
} finally {
  if (cdp) cdp.close();
  try {
    chromeProc.kill();
  } catch {
    /* egal */
  }
  await sleep(350);
  try {
    fs.rmSync(chromeProfile, { recursive: true, force: true });
  } catch {
    /* egal */
  }
}
process.exit(exitCode);
