#!/usr/bin/env node
/**
 * VenoraTuning – Browser-E2E-Test (Headless Chrome + CDP, ohne npm-Abhängigkeiten)
 *
 * Startet server.py, injiziert tests/mock-ble-runtime.js (plus echte js/crypto.js & js/protocol.js)
 * als Web-Bluetooth-Mock und bedient die echte UI wie ein Bluefy-Nutzer auf dem iPhone:
 *  1. Klassisch: Verbinden, Pairing-Overlay + Power-Knopf, Dashboard, Sport-Gate, Sport 32 km/h,
 *     Unlock mit Neustart + Auto-Reconnect, SN-Schreiben (Stock lehnt ab), Raw-Diagnose, Trennen.
 *  2. SN-Schreiben akzeptiert (Simulant „offen“) + Original wiederherstellen.
 *  3. Encryption2 Gen3 (5A B5) und Gen2 (5A A5) – Verbindung, Telemetrie, Sport 32 km/h.
 *
 * Aufruf:  node tests/e2e.mjs
 * Screenshots landen in tests/screenshots/.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, 'tests', 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PYTHON = process.env.PYTHON || 'python';
const PORT = Number(process.env.E2E_PORT || 4173);
const CDP_PORT = Number(process.env.E2E_CDP_PORT || 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Bluefy/2.12.3';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failed = 0;

function ok(cond, msg) {
  if (!cond) throw new Error(`Assertion fehlgeschlagen: ${msg}`);
}
function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg}: erwartet ${JSON.stringify(expected)}, erhalten ${JSON.stringify(actual)}`);
  }
}

// ---------------------------------------------------------------------------
// Mock-Skript für die Seite bauen (ES-Module → klassisches Skript)
// ---------------------------------------------------------------------------

function toClassic(src) {
  return src
    .replace(/^import\s[^;]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^export\s+(?=(async\s+)?(function|class|const|let|var)\b)/gm, '');
}

function buildInjection() {
  const crypto = toClassic(fs.readFileSync(path.join(ROOT, 'js', 'crypto.js'), 'utf8'));
  const protocol = toClassic(fs.readFileSync(path.join(ROOT, 'js', 'protocol.js'), 'utf8'));
  const mock = fs.readFileSync(path.join(ROOT, 'tests', 'mock-ble-runtime.js'), 'utf8');
  const hasImportLeft = /^\s*(import|export)\s/m.test(protocol) || /^\s*(import|export)\s/m.test(crypto);
  if (hasImportLeft) throw new Error('toClassic: import/export im injizierten Skript übrig');
  return `${crypto}\n;\n${protocol}\n;\n${mock}\n;(function () {
  const params = new URLSearchParams(location.search);
  const proto = params.get('proto') === 'v2' ? 'v2' : 'classic';
  const isV2 = proto === 'v2';
  const serial = params.get('serial') || (isV2 ? '1TEG2612A00777' : '1TEB2612A00123');
  const gen2 = params.get('gen2') === '1';
  const gattRead = params.get('gattRead') === '1';
  // Werbename wie beim echten E3 / E3 Pro generisch („KickScooter“); der Schlüssel ist die
  // Seriennummer aus dem GATT-Namen 0x2A00 (bzw. die manuell eingegebene Seriennummer).
  const name = isV2 ? 'KickScooter' : 'E3P 4821';
  installVenoraMock({
    proto,
    gen2,
    name,
    gattName: gattRead ? '' : (isV2 ? serial : name),
    gattReadError: gattRead,
    services: params.get('services') || undefined,
    serial,
    mode: isV2 ? 2 : 1,
    snWritePolicy: params.get('sim') === 'snopen' ? 'accept' : 'reject',
  });
  // Native iOS-App simulieren (WKWebView injiziert window.__VENORA_IOSAPP__; Bluetooth kommt aus Swift)
  if (params.get('app') === '1') window.__VENORA_IOSAPP__ = true;
})();`;
}

// ---------------------------------------------------------------------------
// CDP-Client (WebSocket ist in Node 22+ eingebaut)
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
  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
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

async function fetchJson(url, tries = 80) {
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
  throw new Error(`Nicht erreichbar: ${url} (${lastErr ? lastErr.message : 'Timeout'})`);
}

// ---------------------------------------------------------------------------
// Hauptablauf
// ---------------------------------------------------------------------------

let serverProc = null;
let chromeProc = null;
let chromeProfile = null;
let cdp = null;

function cleanup() {
  try {
    if (cdp) cdp.close();
  } catch {
    /* egal */
  }
  try {
    if (chromeProc && !chromeProc.killed) chromeProc.kill();
  } catch {
    /* egal */
  }
  try {
    if (serverProc && !serverProc.killed) serverProc.kill();
  } catch {
    /* egal */
  }
  try {
    if (chromeProfile) fs.rmSync(chromeProfile, { recursive: true, force: true });
  } catch {
    /* egal */
  }
}

async function main() {
  // ---- Server starten ----
  serverProc = spawn(PYTHON, ['server.py'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  serverProc.stderr.on('data', (d) => (serverErr += d.toString()));
  const health = await fetchJson(`${BASE}/healthz`);
  ok(health.ok === true && health.app === 'venoratuning', 'healthz muss ok liefern');
  console.log(`  Server bereit auf ${BASE} (Version ${health.version})`);

  // Statische Dateien + Sicherheitsheader prüfen
  for (const p of ['/', '/css/style.css', '/js/app.js', '/js/crypto.js', '/js/protocol.js', '/js/ninebot.js', '/js/tuning.js', '/sw.js', '/manifest.webmanifest', '/offline.html', '/assets/qr-bluefy.png', '/assets/icon-192.png']) {
    const res = await fetch(BASE + p);
    ok(res.status === 200, `GET ${p} muss 200 liefern (war ${res.status})`);
  }
  for (const p of ['/server.py', '/tests/e2e.mjs', '/README.md', '/.gitignore', '/js/../server.py', '/%2e%2e/server.py', '/Caddyfile']) {
    const res = await fetch(BASE + p);
    ok(res.status === 404, `GET ${p} darf nicht erreichbar sein (war ${res.status})`);
  }
  const idx = await fetch(BASE + '/');
  const csp = idx.headers.get('content-security-policy') || '';
  ok(csp.includes("default-src 'self'") && csp.includes("script-src 'self'"), 'CSP-Header muss gesetzt sein');
  eq(idx.headers.get('x-content-type-options'), 'nosniff', 'nosniff-Header');
  eq(idx.headers.get('referrer-policy'), 'no-referrer', 'Referrer-Policy');
  console.log('  Statische Dateien, 404-Schutz und Security-Header OK');

  // ---- Chrome starten ----
  chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'venora-e2e-'));
  chromeProc = spawn(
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
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--hide-scrollbars',
      '--mute-audio',
      '--window-size=430,932',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let chromeErr = '';
  chromeProc.stderr.on('data', (d) => (chromeErr += d.toString()));

  const version = await fetchJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
  cdp = new CDP(version.webSocketDebuggerUrl);
  await cdp.open();

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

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

  const S = (method, params) => cdp.send(method, params, sessionId);
  await S('Page.enable');
  await S('Runtime.enable');
  await S('Log.enable');
  await S('Network.enable');
  await S('Network.setCacheDisabled', { cacheDisabled: true });
  await S('Emulation.setDeviceMetricsOverride', {
    width: 430,
    height: 932,
    deviceScaleFactor: 2,
    mobile: true,
    screenWidth: 430,
    screenHeight: 932,
  });
  await S('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await S('Emulation.setUserAgentOverride', {
    userAgent: UA,
    acceptLanguage: 'de-DE,de;q=0.9',
    platform: 'iPhone',
  });
  await S('Page.addScriptToEvaluateOnNewDocument', { source: buildInjection() });

  // ---- Seiten-Helfer ----
  async function ev(expression, { awaitPromise = true } = {}) {
    const r = await S('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`Eval-Fehler: ${(d.exception && d.exception.description) || d.text}\n  Ausdruck: ${expression.slice(0, 240)}`);
    }
    return r.result ? r.result.value : undefined;
  }

  async function waitFor(expression, { timeout = 15000, label = expression } = {}) {
    const start = Date.now();
    let lastErr = null;
    for (;;) {
      try {
        if (await ev(`Boolean(${expression})`)) return true;
        lastErr = null;
      } catch (e) {
        lastErr = e;
      }
      if (Date.now() - start > timeout) {
        let diag = '';
        try {
          diag = await ev(
            `JSON.stringify({ href: location.href, title: document.title, ready: window.__venoraReady, mock: typeof window.__VENORA_MOCK__, app: typeof window.__VENORA_APP__, bt: typeof window.__VENORA_BLUETOOTH__, banner: document.querySelector('#envBannerTitle') && document.querySelector('#envBannerTitle').textContent })`
          );
        } catch {
          /* egal */
        }
        const errs = consoleErrors.length ? `\n  Konsole: ${consoleErrors.slice(-4).join(' | ')}` : '';
        throw new Error(`waitFor-Timeout (${timeout} ms): ${label}${lastErr ? ` – ${lastErr.message}` : ''}\n  Zustand: ${diag}${errs}`);
      }
      await sleep(90);
    }
  }

  async function text(sel) {
    return await ev(`(document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim()`);
  }
  async function hasClass(sel, cls) {
    return await ev(`Boolean(document.querySelector(${JSON.stringify(sel)})?.classList.contains(${JSON.stringify(cls)}))`);
  }
  async function isHidden(sel) {
    return await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return !el || el.hidden || getComputedStyle(el).display === 'none'; })()`);
  }
  async function click(sel) {
    const done = await ev(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return 'fehlt';
      if (el.disabled) return 'deaktiviert';
      el.click();
      return 'ok';
    })()`);
    if (done !== 'ok') throw new Error(`Klick auf ${sel} nicht möglich: ${done}`);
  }
  async function scrollTo(sel) {
    await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el) el.scrollIntoView({ block: 'start' }); window.scrollBy(0, -10); })()`);
    await sleep(220);
  }
  async function shot(name, { full = false } = {}) {
    const params = { format: 'png', fromSurface: true };
    if (full) {
      const m = await S('Page.getLayoutMetrics');
      const w = Math.ceil(m.cssContentSize.width);
      const h = Math.min(7000, Math.ceil(m.cssContentSize.height));
      params.clip = { x: 0, y: 0, width: w, height: h, scale: 1 };
      params.captureBeyondViewport = true;
    }
    const { data } = await S('Page.captureScreenshot', params);
    const buf = Buffer.from(data, 'base64');
    fs.writeFileSync(path.join(SHOTS, name), buf);
    console.log(`  📸 ${name} (${(buf.length / 1024).toFixed(0)} KB${full ? ', voll' : ''})`);
  }
  async function navigate(query) {
    await S('Page.navigate', { url: `${BASE}/${query ? `?${query}` : ''}` });
    await waitFor(`window.__venoraReady === true && Boolean(window.__VENORA_MOCK__) && location.search === ${JSON.stringify(query ? '?' + query : '')}`, {
      timeout: 15000,
      label: `Seite ${query || '/'} geladen`,
    });
  }
  /** Wartet auf das Pairing-Overlay, macht ein Foto (optional) und drückt den Power-Knopf. */
  async function pressPowerWhenPrompted({ timeout = 15000, shotName = null, delayMs = 350 } = {}) {
    await waitFor(`!document.querySelector('#pairOverlay').hidden`, { timeout, label: 'Pairing-Overlay sichtbar' });
    if (shotName) {
      await sleep(180);
      await shot(shotName);
    }
    await sleep(delayMs);
    const pressed = await ev(`window.__VENORA_MOCK__.pressPowerButton()`);
    ok(pressed === true, 'Mock-Power-Knopf muss das Pairing bestätigen');
  }
  async function connect({ pairShot = null } = {}) {
    await click('#btnConnect');
    // Entweder Pairing nötig (Overlay) oder direkt verbunden (gespeicherter Schlüssel)
    const start = Date.now();
    let handled = false;
    for (;;) {
      if (await ev(`!document.querySelector('#pairOverlay').hidden`)) {
        if (!handled) {
          handled = true;
          if (pairShot) {
            await sleep(220);
            await shot(pairShot);
          }
          await sleep(320);
          const pressed = await ev(`window.__VENORA_MOCK__.pressPowerButton()`);
          ok(pressed === true, 'Mock-Power-Knopf muss das Pairing bestätigen');
        }
      }
      if (await ev(`window.__VENORA_APP__.state.connected === true && !document.querySelector('#dashCard').hidden`)) break;
      if (Date.now() - start > 30000) {
        const diag = await ev(
          `JSON.stringify({ connected: window.__VENORA_APP__.state.connected, busy: window.__VENORA_APP__.state.busy, prompt: window.__VENORA_APP__.state.pairPrompts, overlay: !document.querySelector('#pairOverlay').hidden, connErr: document.querySelector('#connectError').textContent, snap: window.__VENORA_MOCK__.snapshot(), log: Array.from(document.querySelectorAll('#logView div')).slice(-8).map(e => e.textContent) })`
        ).catch((e) => String(e));
        const errs = consoleErrors.length ? `\n  Konsole: ${consoleErrors.slice(-4).join(' | ')}` : '';
        throw new Error(`Verbindung kam nicht zustande: ${diag}${errs}`);
      }
      await sleep(70);
    }
    await waitFor(`document.querySelector('#tBattery').textContent.trim() === '78%'`, { timeout: 20000, label: 'Dashboard-Telemetrie (Akku 78 %)' });
  }

  const snap = () => ev(`window.__VENORA_MOCK__.snapshot()`);

  // =========================================================================
  // PHASE 1 – Klassisch, Stock-Firmware (SN-Schreiben wird abgelehnt)
  // =========================================================================
  console.log('\n[Phase 1] Klassisch: Verbinden, Dashboard, Sport 32, Unlock+Reconnect, SN (abgelehnt), Diagnose');
  await navigate('');
  eq((await text('#envBannerTitle')), 'Bluefy erkannt · Web Bluetooth aktiv', 'Bluefy-Banner');
  eq(await isHidden('#bluefyHint'), true, 'Bluefy-Hinweis muss in Bluefy ausgeblendet sein');
  eq(await ev(`document.querySelector('#btnConnect').disabled`), false, 'Verbinden-Button aktiv');
  const bluefyHref = await ev(`document.querySelector('#bluefyOpen').href`);
  ok(bluefyHref.startsWith('bluefy://open?url=https%3A%2F%2Fvenoratuning.duckdns.org'), `Bluefy-Deep-Link (${bluefyHref})`);
  eq(await text('#connBadge'), 'Getrennt', 'Start-Badge');
  eq(await isHidden('#dashCard'), true, 'Dashboard anfangs verborgen');
  await sleep(350);
  await shot('01-start.png', { full: true });

  await click('#btnConnect');
  await waitFor(`!document.querySelector('#pairOverlay').hidden`, { timeout: 10000, label: 'Pairing-Overlay' });
  ok((await text('#pairSerial')).includes('SN 1TEB2612A00123'), 'Pairing-Overlay zeigt Seriennummer');
  ok((await text('#pairCountdown')).match(/^\d+$/), 'Countdown sichtbar');
  await sleep(260);
  await shot('02-pairing.png');
  await sleep(250);
  ok((await ev(`window.__VENORA_MOCK__.pressPowerButton()`)) === true, 'Power-Knopf bestätigt Pairing');
  await waitFor(`window.__VENORA_APP__.state.connected === true && !document.querySelector('#dashCard').hidden`, { timeout: 15000, label: 'verbunden' });
  await waitFor(`document.querySelector('#tBattery').textContent.trim() === '78%'`, { timeout: 20000, label: 'Telemetrie' });
  await waitFor(`document.querySelector('#pairOverlay').hidden === true`, { timeout: 5000, label: 'Overlay geschlossen' });

  ok((await text('#ciProto')).includes('Klassisch'), 'Protokollinfo klassisch');
  eq(await text('#ciName'), 'E3P 4821', 'Gerätename');
  eq(await text('#ciSerial'), '1TEB2612A00123', 'Seriennummer in Conn-Info');
  eq(await text('#ciEndpoint'), 'classicNus', 'Endpoint');
  ok((await text('#connBadge')).includes('Verbunden'), 'Badge verbunden');
  eq(await text('#tMode'), 'D', 'Fahrmodus D');
  eq(await text('#tSLimit'), '25 km/h', 'S-Limit 25 km/h');
  eq(await text('#tGear'), '25 km/h', 'GearSR 25 km/h');
  eq(await text('#tSpeed'), '0.0', 'Tempo 0.0');
  eq(await text('#tRange'), '23.4', 'Reichweite 23.4 km');
  eq(await text('#tMileage'), '1234.6', 'km-Stand');
  eq(await text('#tTemp'), '29.5', 'Temperatur');
  eq(await text('#tErr'), '0 / 0', 'Fehler/Warnung');
  eq(await text('#snCurrent'), '1TEB2612A00123', 'SN-Anzeige');
  eq(await text('#snRegion'), 'EU (1TEB · 25 km/h)', 'Region EU');
  eq(await isHidden('#actionsCard'), false, 'Aktionen sichtbar');
  eq(await isHidden('#snCard'), false, 'SN-Karte sichtbar');
  eq(await isHidden('#btnUnlock'), false, 'Unlock sichtbar');
  eq(await ev(`document.querySelector('#btnSport32').disabled`), false, 'Sport-Button aktiv');
  ok((await snap()).stats.pairConfirmVia === 'button', 'Pairing über Power-Knopf');
  await ev(`document.querySelector('#dashCard').scrollIntoView({ block: 'start' }); window.scrollBy(0, -10)`);
  await sleep(300);
  await shot('03-dashboard.png');

  // ---- Sport-Gate (Modus D → Hinweis) ----
  await scrollTo('#actionsCard');
  await click('#btnSport32');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-warn')`, { timeout: 20000, label: 'Sport-Gate Hinweis' });
  ok((await text('#actionResult')).includes('Sport-Modus nicht aktiv'), 'Hinweis Sport-Modus');
  eq(await isHidden('#sportModeHelp'), false, 'Sport-Hilfe sichtbar');
  ok((await text('#actionSteps')).includes('0x75 = 1'), 'Schritt zeigt 0x75 = 1');
  eq((await snap()).regs[0x64], 250, 'ohne Sport-Modus darf nichts geschrieben werden');
  await scrollTo('#actionsCard');
  await sleep(200);
  await shot('04-sport-gate.png');

  // ---- Sport-Modus am Roller + erneut prüfen ----
  await ev(`window.__VENORA_MOCK__.pressSportMode()`);
  await click('#btnSportRecheck');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 25000, label: 'Sport 32 bestätigt' });
  ok((await text('#actionResult')).includes('32 km/h im Sport-Modus gesetzt & bestätigt'), 'Erfolgstext Sport 32');
  ok((await text('#actionResult')).includes('Readback'), 'Erfolgstext nennt Readback');
  eq(await isHidden('#sportModeHelp'), true, 'Sport-Hilfe wieder verborgen');
  let s = await snap();
  eq(s.regs[0x64], 320, 'Register 0x64 = 320');
  eq(s.regs[0x6f], 320, 'Register 0x6F = 320');
  eq(s.regs[0x94], 320, 'Register 0x94 = 320');
  ok((await text('#actionSteps')).includes('0x64 = 320 ✓'), 'Readback-Schritt 0x64 = 320');
  ok((await text('#actionSteps')).includes('0x6F = 320 ✓'), 'Readback-Schritt 0x6F = 320');
  ok((await text('#actionSteps')).includes('0x94 = 320 ✓'), 'Readback-Schritt 0x94 = 320');
  await waitFor(`document.querySelector('#tSLimit').textContent.trim() === '32 km/h'`, { timeout: 15000, label: 'Kachel S-Limit = 32 km/h' });
  eq(await text('#tGear'), '32 km/h', 'Kachel GearSR 32 km/h');
  eq(await hasClass('#tileMode', 'is-sport'), true, 'Modus-Kachel Sport hervorgehoben');
  eq(await text('#tMode'), 'S', 'Modus-Kachel S');
  await scrollTo('#actionsCard');
  await sleep(200);
  await shot('05-sport32-ok.png');

  // ---- Unlock mit Neustart + automatischer Wiederverbindung ----
  await click('#btnUnlock');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-busy') && /Wiederverbindung/.test(document.querySelector('#actionResult').textContent)`, {
    timeout: 20000,
    label: 'Unlock: Reconnect-Fortschritt',
  });
  await scrollTo('#actionsCard');
  await shot('06-unlock-reconnect.png');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 45000, label: 'Unlock abgeschlossen' });
  ok((await text('#actionResult')).includes('Unlock abgeschlossen'), 'Unlock-Erfolgstext');
  ok((await text('#actionSteps')).includes('Neustart erkannt'), 'Schritt: Neustart erkannt');
  s = await snap();
  eq(s.stats.unlockCount, 1, 'Unlock-Befehl genau einmal gesendet');
  eq(s.stats.rebootCount, 1, 'Mock-Neustart ausgelöst');
  ok(s.stats.connectCount >= 2, `Reconnect erfolgt (connectCount=${s.stats.connectCount})`);
  eq(s.stats.requestCount, 1, 'kein zweiter Gerätedialog nötig');
  eq(await ev(`window.__VENORA_APP__.state.pairPrompts`), 1, 'keine erneute Power-Knopf-Aufforderung nach Neustart');
  eq(s.stats.pingCount, 2, 'Reconnect nutzt PING mit gespeichertem App-Key (bereits gepaart)');
  eq(s.stats.initCount, 2, 'Reconnect läuft über INIT + PING');
  eq(await ev(`window.__VENORA_APP__.state.connected`), true, 'nach Reconnect verbunden');
  await waitFor(`document.querySelector('#tBattery').textContent.trim() === '78%'`, { timeout: 15000, label: 'Telemetrie nach Reconnect' });
  await scrollTo('#actionsCard');
  await sleep(200);
  await shot('07-unlock-done.png');

  // ---- SN-Regionstest: Stock-Firmware lehnt ab ----
  await scrollTo('#snCard');
  await ev(`(() => { const sel = document.querySelector('#snTargetPreset'); sel.value = 'US'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(`document.querySelector('#snPreview').textContent.trim() === '1TEK2612A00123'`, { timeout: 5000, label: 'SN-Vorschau' });
  ok((await text('#snPrefixHint')).includes('US-Variante'), 'Präfix-Hinweis');
  eq(await isHidden('#snCustomWrap'), true, 'eigenes Präfixfeld verborgen');
  // Eigenes Präfix kurz prüfen
  await ev(`(() => { const sel = document.querySelector('#snTargetPreset'); sel.value = 'CUSTOM'; sel.dispatchEvent(new Event('change', { bubbles: true })); const inp = document.querySelector('#snCustomPrefix'); inp.value = '1tez'; inp.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  eq(await isHidden('#snCustomWrap'), false, 'eigenes Präfixfeld sichtbar bei CUSTOM');
  eq(await ev(`document.querySelector('#snCustomPrefix').value`), '1TEZ', 'Präfix wird bereinigt (Großbuchstaben)');
  eq(await text('#snPreview'), '1TEZ2612A00123', 'Vorschau eigenes Präfix');
  await ev(`(() => { const sel = document.querySelector('#snTargetPreset'); sel.value = 'US'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(`document.querySelector('#snPreview').textContent.trim() === '1TEK2612A00123'`, { timeout: 5000, label: 'SN-Vorschau US' });
  eq(await ev(`document.querySelector('#btnSnWrite').disabled`), false, 'SN-Schreiben-Button aktiv');
  await click('#btnSnWrite');
  await waitFor(`!document.querySelector('#confirmModal').hidden`, { timeout: 4000, label: 'Bestätigungsdialog' });
  ok((await text('#confirmBody')).includes('1TEB2612A00123') && (await text('#confirmBody')).includes('1TEK2612A00123'), 'Dialog zeigt Alt/Neu');
  await sleep(200);
  await shot('08-sn-confirm.png');
  await click('#confirmOk');
  await waitFor(`document.querySelector('#confirmModal').hidden === true`, { timeout: 4000, label: 'Dialog schließt' });
  await waitFor(`document.querySelector('#snResult').classList.contains('is-fail')`, { timeout: 60000, label: 'SN abgelehnt (Stock)' });
  ok((await text('#snResult')).includes('SN-Änderung abgelehnt'), 'Ablehnungstext');
  const snSteps = await ev(`Array.from(document.querySelectorAll('#snSteps li .st-label')).map(e => e.textContent)`);
  eq(snSteps.filter((t) => /^Versuch \d/.test(t)).length, 4, 'alle 4 Schreibwege einzeln versucht');
  s = await snap();
  eq(s.serial, '1TEB2612A00123', 'Mock-SN unverändert');
  eq(await text('#snCurrent'), '1TEB2612A00123', 'Angezeigte SN unverändert');
  eq(s.regs[0x64], 320, 'Register unverändert');
  // 4 dokumentierte Schreibwege; der ACK-Weg (cmd 0x02) wird nach Timeout einmal wiederholt → 5 Frames
  eq(s.stats.snAttempts, 5, 'Schreibversuche: 4 Wege, ACK-Weg mit 1 Wiederholung');
  eq(s.stats.snAccepted, 0, 'kein Schreibversuch akzeptiert');
  ok((await text('#snBackupInfo')).includes('1TEB2612A00123'), 'Original-Backup angezeigt');
  await scrollTo('#snCard');
  await sleep(200);
  await shot('09-sn-rejected.png');

  // ---- Diagnose: Raw-Read ----
  await scrollTo('#diagCard');
  await ev(`document.querySelector('#appKeyDetails').open = true; document.querySelector('#rawDetails').open = true;`);
  await click('#btnRawRead');
  await waitFor(`/✓ Antwort/.test(document.querySelector('#rawOut').textContent)`, { timeout: 10000, label: 'Raw-Read-Antwort' });
  const rawOut = await text('#rawOut');
  ok(rawOut.includes('Hex: 4001') && rawOut.includes('u16 LE: 320'), `Raw-Read 0x20/0x64 zeigt 0x0140 = 320 (war: ${rawOut})`);
  // Zweiter Read: Akkustand 0x20/0xB4
  await ev(`(() => { const el = document.querySelector('#rawIndex'); el.value = 'B4'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await click('#btnRawRead');
  await waitFor(`/Hex: 4[eE]00/i.test(document.querySelector('#rawOut').textContent)`, { timeout: 10000, label: 'Raw-Read Akku 0xB4' });
  ok((await text('#rawOut')).includes('u16 LE: 78'), 'Raw-Read 0xB4 = 78');
  await scrollTo('#rawDetails');
  await sleep(250);
  await shot('10-diagnostics.png');

  // ---- Log & Trennen ----
  const logCount = Number(await text('#logCount'));
  ok(logCount >= 15, `Log enthält Einträge (${logCount})`);
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false && document.querySelector('#dashCard').hidden === true`, { timeout: 10000, label: 'getrennt' });
  ok((await text('#connBadge')).includes('Getrennt'), 'Badge nach Trennen');
  eq(await isHidden('#connInfo'), true, 'Conn-Info nach Trennen verborgen');
  eq(await isHidden('#snCard'), true, 'SN-Karte nach Trennen verborgen');

  // =========================================================================
  // PHASE 2 – SN-Schreiben akzeptiert + Original wiederherstellen
  // =========================================================================
  console.log('\n[Phase 2] SN-Schreiben akzeptiert (Simulant „offen“) + Original wiederherstellen');
  await navigate('sim=snopen');
  eq(await ev(`document.querySelector('#dashCard').hidden`), true, 'frische Seite: Dashboard verborgen');
  await connect();
  s = await snap();
  eq(s.serial, '1TEB2612A00123', 'Start-SN');
  eq(s.stats.pairConfirmVia, 'button', 'frischer Mock: erneutes Pairing mit gespeichertem App-Key');

  await scrollTo('#snCard');
  await ev(`(() => { const sel = document.querySelector('#snTargetPreset'); sel.value = 'US'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(`document.querySelector('#snPreview').textContent.trim() === '1TEK2612A00123'`, { timeout: 5000, label: 'SN-Vorschau US' });
  await click('#btnSnWrite');
  await waitFor(`!document.querySelector('#confirmModal').hidden`, { timeout: 4000, label: 'Bestätigungsdialog' });
  await click('#confirmOk');
  await waitFor(`document.querySelector('#snResult').classList.contains('is-ok')`, { timeout: 45000, label: 'SN akzeptiert' });
  ok((await text('#snResult')).includes('Seriennummer geändert'), 'Erfolgstext SN');
  await waitFor(`document.querySelector('#snCurrent').textContent.trim() === '1TEK2612A00123'`, { timeout: 15000, label: 'SN-Anzeige aktualisiert' });
  eq(await text('#snRegion'), 'US (1TEK · 32 km/h)', 'Region US');
  eq(await isHidden('#btnSnRestore'), false, 'Restore-Button sichtbar');
  await waitFor(`document.querySelector('#btnSnRestore').disabled === false && document.querySelector('#btnSnWrite').disabled === true`, { timeout: 20000, label: 'Buttons nach SN-Schreiben aktualisiert' });
  s = await snap();
  eq(s.serial, '1TEK2612A00123', 'Mock-SN geändert');
  eq(s.gattName, '1TEK2612A00123', 'GATT-Name geändert');
  eq(s.regs[0x64], 320, 'Simulant: 0x64 = 320 nach US-SN');
  eq(s.stats.snAccepted, 1, 'genau ein akzeptierter Schreibvorgang');
  await waitFor(`document.querySelector('#tSLimit').textContent.trim() === '32 km/h'`, { timeout: 15000, label: 'Kachel nach SN-Übernahme 32 km/h' });
  await scrollTo('#snCard');
  await sleep(250);
  await shot('11-sn-accepted.png');

  // Sport 32 mit US-Region (1TEK): wird als Region-Freigabe ohne BLE-Schreibzugriff bestätigt
  await ev(`window.__VENORA_MOCK__.pressSportMode()`);
  await scrollTo('#actionsCard');
  await click('#btnSport32');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 25000, label: 'Sport 32 via US-Region' });
  ok((await text('#actionResult')).includes('32 km/h über US-Region aktiv'), 'Erfolgstext US-Region');
  ok((await text('#actionResult')).includes('schreibgeschützt'), 'Hinweis auf schreibgeschützte Register');
  await sleep(200);
  await shot('11b-sn-us-sport32.png');

  // Original wiederherstellen
  await click('#btnSnRestore');
  await waitFor(`!document.querySelector('#confirmModal').hidden`, { timeout: 4000, label: 'Restore-Dialog' });
  ok((await text('#confirmTitle')).includes('Original-SN'), 'Restore-Dialogtitel');
  await click('#confirmOk');
  await waitFor(`document.querySelector('#snResult').classList.contains('is-ok') && /Original-SN wiederhergestellt/.test(document.querySelector('#snResult').textContent)`, {
    timeout: 45000,
    label: 'Original wiederhergestellt',
  });
  await waitFor(`document.querySelector('#snCurrent').textContent.trim() === '1TEB2612A00123'`, { timeout: 15000, label: 'SN wieder Original' });
  s = await snap();
  eq(s.serial, '1TEB2612A00123', 'Mock-SN wiederhergestellt');
  eq(s.regs[0x64], 250, 'Register wieder 250');
  eq(s.stats.snAccepted, 2, 'zweiter akzeptierter Schreibvorgang');
  await waitFor(`document.querySelector('#btnSnRestore').disabled === true && document.querySelector('#btnSnWrite').disabled === true`, { timeout: 20000, label: 'Buttons nach Wiederherstellung aktualisiert' });
  await waitFor(`document.querySelector('#tSLimit').textContent.trim() === '25 km/h'`, { timeout: 15000, label: 'Kachel wieder 25 km/h' });
  await scrollTo('#snCard');
  await sleep(250);
  await shot('12-sn-restored.png');
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false`, { timeout: 10000, label: 'Phase 2 getrennt' });

  // =========================================================================
  // PHASE 3 – Encryption2 Gen3 (5A B5) & Gen2 (5A A5)
  // =========================================================================
  console.log('\n[Phase 3] Encryption2: Gen3 (5A B5) und Gen2 (5A A5)');
  await navigate('proto=v2&gen2=0');
  await connect();
  ok((await text('#ciProto')).includes('Encryption2') && (await text('#ciProto')).includes('Gen3'), `Protokollinfo Gen3 (${await text('#ciProto')})`);
  eq(await text('#ciEndpoint'), 'nb', 'Endpoint nb');
  eq(await text('#ciSerial'), '1TEG2612A00777', 'SN E3 Pro (Gen3)');
  eq(await text('#tMode'), 'S', 'Gen3: Sportmodus aktiv');
  await scrollTo('#actionsCard');
  await click('#btnSport32');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 30000, label: 'Gen3 Sport 32' });
  s = await snap();
  eq(s.gen2, false, 'Gen3-Modus');
  eq(s.regs[0x64], 320, 'Gen3 0x64 = 320');
  eq(s.regs[0x6f], 320, 'Gen3 0x6F = 320');
  eq(s.regs[0x94], 320, 'Gen3 0x94 = 320');
  eq(s.stats.v2Auth, 1, 'Gen3 AUTH akzeptiert');
  await waitFor(`document.querySelector('#tSLimit').textContent.trim() === '32 km/h'`, { timeout: 15000, label: 'Gen3 Kachel 32 km/h' });
  await scrollTo('#actionsCard');
  await sleep(250);
  await shot('13-v2-gen3.png');
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false`, { timeout: 10000, label: 'Gen3 getrennt' });

  await navigate('proto=v2&gen2=1');
  await connect();
  ok((await text('#ciProto')).includes('Encryption2') && (await text('#ciProto')).includes('Gen2'), `Protokollinfo Gen2 (${await text('#ciProto')})`);
  eq(await text('#ciSerial'), '1TEG2612A00777', 'SN E3 Pro (Gen2)');
  await scrollTo('#actionsCard');
  await click('#btnSport32');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 30000, label: 'Gen2 Sport 32' });
  s = await snap();
  eq(s.gen2, true, 'Gen2-Modus');
  eq(s.regs[0x64], 320, 'Gen2 0x64 = 320');
  eq(s.regs[0x6f], 320, 'Gen2 0x6F = 320');
  eq(s.regs[0x94], 320, 'Gen2 0x94 = 320');
  eq(s.stats.v2Auth, 1, 'Gen2 AUTH akzeptiert');
  await waitFor(`document.querySelector('#tSLimit').textContent.trim() === '32 km/h'`, { timeout: 15000, label: 'Gen2 Kachel 32 km/h' });
  await scrollTo('#actionsCard');
  await sleep(250);
  await shot('14-v2-gen2.png');
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false`, { timeout: 10000, label: 'Gen2 getrennt' });

  // -------------------------------------------------------------------------
  // Phase 3b – E3-Fehlerbild aus Bluefy: Werbename „KickScooter“, GATT-Name (0x2A00)
  // nicht lesbar, nur Nordic-UART-Service → Seriennummer manuell eintragen, Encryption2
  // über NUS (Gen3 5A B5); zusätzlich Board 0x21 + Write mit Antwort erzwingen.
  // -------------------------------------------------------------------------
  console.log('  [Phase 3b] E3-Fall: GATT-Name nicht lesbar, manuelle Seriennummer, Encryption2 Gen3 über NUS');
  await navigate('proto=v2&gen2=0&services=nus&gattRead=1');
  ok(await isHidden('#connectOpts') === false, 'Verbindungsoptionen sichtbar');
  await ev(`(() => {
    const inp = document.querySelector('#manualSerialInput');
    inp.value = '1teg2612a00777';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  eq(await ev(`document.querySelector('#manualSerialInput').value`), '1TEG2612A00777', 'Seriennummer normalisiert');
  ok((await text('#connOptsStatus')).includes('Seriennummer aktiv: 1TEG2612A00777'), 'Status zeigt aktive Seriennummer');
  await connect({ pairShot: '14b-v2-nus-pair.png' });
  ok((await text('#ciProto')).includes('Encryption2') && (await text('#ciProto')).includes('Gen3'), `Protokollinfo NUS Gen3 (${await text('#ciProto')})`);
  eq(await text('#ciEndpoint'), 'classicNus', 'Endpoint classicNus');
  eq(await text('#ciName'), '1TEG2612A00777', 'Schlüssel = manuelle Seriennummer');
  ok((await text('#ciKey')).includes('manuelle Seriennummer'), `Schlüsselquelle (${await text('#ciKey')})`);
  eq(await text('#ciSerial'), '1TEG2612A00777', 'SN über NUS Gen3');
  const logText3b = await ev(`document.querySelector('#logView').textContent`);
  ok(logText3b.includes('GATT-Name (0x2A00) nicht lesbar'), 'GATT-Lesefehler wird im Log angezeigt');
  eq(await ev(`window.__VENORA_MOCK__.snapshot().channel`), 'nus', 'Mock-Kanal NUS');
  eq(await ev(`window.__VENORA_MOCK__.snapshot().v2Stored`), true, 'Pairing-Passwort gespeichert');
  await scrollTo('#actionsCard');
  await click('#btnSport32');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 30000, label: 'NUS Gen3 Sport 32' });
  s = await snap();
  eq(s.regs[0x64], 320, 'NUS Gen3 0x64 = 320');
  await waitFor(`document.querySelector('#tSLimit').textContent.trim() === '32 km/h'`, { timeout: 15000, label: 'NUS Gen3 Kachel 32 km/h' });
  await scrollTo('#actionsCard');
  await sleep(250);
  await shot('14b-v2-nus-manual.png');
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false`, { timeout: 10000, label: 'NUS Gen3 getrennt' });

  // =========================================================================
  // PHASE 3c – Native iOS-App (WKWebView, window.__VENORA_IOSAPP__):
  // kein Bluefy-Banner, kein QR-Code, kein HTTPS-Zwang; Bluetooth über die injizierte Brücke.
  // =========================================================================
  console.log('\n[Phase 3c] Native App-Modus: kein Bluefy-Hinweis, Verbindung + Sport 32 über Brücke');
  await navigate('proto=v2&app=1&services=nus');
  // Phase 3b hat die manuelle Seriennummer gespeichert – hier ohne manuelle Option testen (GATT-Name 0x2A00).
  await ev(`localStorage.removeItem('venora.manualSerial'); localStorage.removeItem('venora.pairPwd');`);
  await navigate('proto=v2&app=1&services=nus');
  ok(await isHidden('#envBanner') === true, 'Kein Umgebungsbanner in der nativen App');
  ok(await isHidden('#bluefyHint') === true, 'Kein Bluefy-QR-Hinweis in der nativen App');
  ok(await isHidden('#bluefyOpenTop') === true, 'Kein Bluefy-Button in der nativen App');
  ok((await ev(`document.querySelector('#logView').textContent`)).includes('Native iOS-App erkannt'), 'Log meldet native App');
  ok((await ev(`document.querySelector('#btnConnect').disabled`)) === false, 'Verbinden-Knopf aktiv');
  await connect({ pairShot: '14c-app-mode-pair.png' });
  ok((await text('#ciProto')).includes('Encryption2'), `App-Modus: Protokoll (${await text('#ciProto')})`);
  eq(await text('#ciName'), '1TEG2612A00777', 'App-Modus: Schlüssel aus GATT-Name');
  ok((await text('#ciKey')).includes('GATT-Name (0x2A00)'), `App-Modus: Schlüsselquelle (${await text('#ciKey')})`);
  eq(await text('#tMode'), 'S', 'App-Modus: Sportmodus aktiv');
  await scrollTo('#actionsCard');
  await click('#btnSport32');
  await waitFor(`document.querySelector('#actionResult').classList.contains('is-ok')`, { timeout: 30000, label: 'App-Modus Sport 32' });
  s = await snap();
  eq(s.regs[0x64], 320, 'App-Modus 0x64 = 320');
  await sleep(250);
  await shot('14c-app-mode-connected.png');
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false`, { timeout: 10000, label: 'App-Modus getrennt' });

  // =========================================================================
  // PHASE 4 – Umgebungsbanner (Nicht-Bluefy-Browser, fehlendes Web Bluetooth)
  // =========================================================================
  console.log('\n[Phase 4] Umgebungsbanner: Nicht-Bluefy-Browser & fehlendes Web Bluetooth');
  await S('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    acceptLanguage: 'de-DE,de;q=0.9',
    platform: 'iPhone',
  });
  await navigate('');
  eq(await text('#envBannerTitle'), 'Web Bluetooth verfügbar', 'Banner für Nicht-Bluefy-Browser');
  eq(await isHidden('#bluefyHint'), false, 'Bluefy-Hinweis mit QR-Code sichtbar');
  await waitFor(`(() => { const i = document.querySelector('#qrImg'); return i.complete && i.naturalWidth > 0; })()`, { timeout: 6000, label: 'QR-Code geladen' });
  ok((await ev(`document.querySelector('#bluefyOpen').href`)).startsWith('bluefy://open?url='), 'Bluefy-Button im Hinweis');
  await sleep(300);
  await shot('15-non-bluefy.png');

  // Web Bluetooth „fehlt“ (z. B. Safari ohne Bluefy-Mock) → Warnbanner + Button deaktiviert
  await ev(`(() => {
    window.__VENORA_BLUETOOTH__ = undefined;
    try { Object.defineProperty(navigator, 'bluetooth', { value: undefined, configurable: true }); } catch {}
    window.__VENORA_APP__.refreshEnvironment();
  })()`);
  eq(await text('#envBannerTitle'), 'Kein Web Bluetooth in diesem Browser', 'Warnbanner ohne Web Bluetooth');
  eq(await isHidden('#bluefyHint'), false, 'Bluefy-Hinweis bleibt sichtbar');
  eq(await ev(`document.querySelector('#btnConnect').disabled`), true, 'Verbinden-Button deaktiviert ohne Web Bluetooth');
  ok((await hasClass('#envBanner', 'banner-warn')), 'Banner als Warnung gestaltet');
  await sleep(200);
  await shot('16-no-bluetooth.png');

  // =========================================================================
  // PHASE 5 – Neues Red-Design: Dashboard, Tools, Zero Start, Utilities
  // =========================================================================
  console.log('\n[Phase 5] Neues Red-Design: Dashboard, Tools, Zero Start & Utilities');
  await S('Emulation.setUserAgentOverride', { userAgent: '', acceptLanguage: 'de-DE,de;q=0.9', platform: 'iPhone' });
  await ev('localStorage.clear()');
  await navigate('');
  ok(await isHidden('#homeView') === false, 'Home-Ansicht sichtbar');
  await sleep(250);
  await shot('17-home.png', { full: true });
  await connect();
  await waitFor(`document.querySelector('#scooterView').hidden === false && document.querySelector('#homeView').hidden === true`, { timeout: 8000, label: 'Scooter-Ansicht nach Verbindung' });
  await waitFor(`document.querySelector('#nSerial').textContent.trim() === '1TEB2612A00123'`, { timeout: 15000, label: 'Info-Tab SN' });
  ok((await text('#nRegion')).includes('EU'), 'Info-Tab Region EU');
  eq(await text('#nDrv'), '2.0.3', 'Info-Tab DRV');
  await sleep(200);
  await shot('18-new-info.png', { full: true });

  // Dashboard öffnen
  await click('#btnOpenDash');
  await waitFor(`document.querySelector('#panelDash').hidden === false`, { timeout: 5000, label: 'Dashboard-Panel sichtbar' });
  await waitFor(`document.querySelectorAll('#dashCards .dash-card').length >= 6`, { timeout: 5000, label: 'Dashboard-Karten gerendert' });
  ok((await text('#dashSpeed')).length > 0, 'Tacho zeigt Wert');
  ok((await text('#dashPct')).includes('%'), 'Akkustand im Gauge');
  await sleep(250);
  await shot('19-new-dashboard.png');
  // Dashboard-Editor
  await click('#btnDashEdit');
  await waitFor(`document.querySelector('#dashEditCard').hidden === false`, { timeout: 4000, label: 'Dashboard-Editor sichtbar' });
  ok((await ev(`document.querySelector('#selGauge').value`)) === 'dial', 'Gauge-Auswahl Dial');
  await shot('20-dashboard-edit.png');
  await click('#btnDashDone');
  await waitFor(`document.querySelector('#dashEditCard').hidden === true`, { timeout: 4000, label: 'Dashboard-Editor geschlossen' });

  // Tools-Tab + Zero Start
  await ev(`document.querySelector('.sc-tab[data-tab="tools"]').click()`);
  await waitFor(`document.querySelector('#panelTools').hidden === false`, { timeout: 4000, label: 'Tools-Panel sichtbar' });
  await waitFor(`document.querySelector('#valStartSpeed').textContent.includes('km/h')`, { timeout: 6000, label: 'Startgeschwindigkeit angezeigt' });
  ok((await text('#valSportMax')).includes('km/h'), 'Sport max speed angezeigt');
  await sleep(200);
  await shot('21-tools.png', { full: true });
  await click('#btnZeroStart');
  await waitFor(`!document.querySelector('#sheetOverlay').hidden && /Zero Start bestätigt/.test(document.querySelector('#sheetContent').textContent)`, { timeout: 20000, label: 'Zero-Start-Ergebnis' });
  eq((await snap()).regs[0x7f], 0, 'Mock: 0x7F = 0 (Zero Start)');
  await sleep(200);
  await shot('22-zero-start-ok.png');
  await ev(`document.querySelector('#sheetContent [data-close-sheet]').click()`);
  await waitFor(`document.querySelector('#sheetOverlay').hidden === true`, { timeout: 4000, label: 'Sheet geschlossen' });

  // Regler ändern + speichern (Sport 30, Drive 25, Start 0.0, Cruise ein)
  await ev(`(() => {
    const setRange = (id, v) => { const el = document.querySelector(id); el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    setRange('#rngSportMax', 30); setRange('#rngDriveMax', 25); setRange('#rngStartSpeed', 0);
    document.querySelector('#tglCruise').click();
  })()`);
  await waitFor(`document.querySelector('#btnSaveConfig').disabled === false`, { timeout: 4000, label: 'Speichern-Button aktiv' });
  await click('#btnSaveConfig');
  await waitFor(`!document.querySelector('#sheetOverlay').hidden && /Einstellungen gespeichert/.test(document.querySelector('#sheetContent').textContent)`, { timeout: 30000, label: 'Einstellungen bestätigt' });
  s = await snap();
  eq(s.regs[0x64], 300, 'Sport max speed: 0x64 = 300');
  eq(s.regs[0x63], 250, 'Drive max speed: 0x63 = 250');
  eq(s.regs[0x7f], 0, 'Start speed: 0x7F = 0');
  eq(s.regs[0x7c], 1, 'Cruise control: 0x7C = 1');
  ok((await text('#sheetContent')).includes('Readback'), 'Speichern-Sheet nennt Readback');
  await shot('23-settings-saved.png');
  await ev(`document.querySelector('#sheetContent [data-close-sheet]').click()`);

  // Utilities-Sheet + Region-Sheet (nicht schreiben, nur UI)
  await click('#btnUtilities');
  await waitFor(`!document.querySelector('#sheetOverlay').hidden && /Utilities/.test(document.querySelector('#sheetContent').textContent)`, { timeout: 4000, label: 'Utilities-Sheet' });
  await ev(`document.querySelector('[data-util="region"]').click()`);
  await waitFor(`/Change region/.test(document.querySelector('#sheetContent').textContent)`, { timeout: 4000, label: 'Region-Sheet' });
  ok((await ev(`document.querySelectorAll('[data-region]').length`)) >= 3, 'Regionsoptionen vorhanden');
  await shot('24-region-sheet.png');
  await ev(`document.querySelector('#sheetContent [data-close-sheet]').click()`);

  // Info: Device details
  await ev(`document.querySelector('.sc-tab[data-tab="info"]').click()`);
  await click('#btnDeviceDetails');
  await waitFor(`/Device details/.test(document.querySelector('#sheetContent').textContent)`, { timeout: 4000, label: 'Device-details-Sheet' });
  ok((await text('#sheetContent')).includes('e3_DRV_AT32F415CxT7'), 'Device details zeigt DRV-Board');
  await shot('25-device-details.png');
  await ev(`document.querySelector('#sheetContent [data-close-sheet]').click()`);
  await click('#btnDisconnect');
  await waitFor(`window.__VENORA_APP__.state.connected === false && document.querySelector('#homeView').hidden === false`, { timeout: 10000, label: 'nach Phase 5 getrennt' });

  // =========================================================================
  // Konsole / Fehler
  // =========================================================================
  console.log('\n[Abschluss] Konsole & Fehler');
  // Erwartete Warnungen durch absichtliche Negativtests (Log-Konsole), aber keine Fehler/Exceptions
  const realErrors = consoleErrors.filter((e) => !/Failed to load resource/.test(e));
  if (consoleErrors.length) {
    console.log('  Konsolen-Meldungen:', consoleErrors.length);
    for (const e of consoleErrors.slice(0, 12)) console.log('   -', e.slice(0, 240));
  }
  ok(consoleErrors.length === 0, `keine Konsolenfehler (${consoleErrors.length})`);
  console.log('  Keine Exceptions, keine console.error, keine CSP-Verstöße.');
  console.log('\n✅ E2E abgeschlossen – alle Phasen erfolgreich.');
}

// ---------------------------------------------------------------------------

const t0 = Date.now();
try {
  await main();
  results.push({ ok: true });
} catch (e) {
  failed = 1;
  console.error(`\n❌ E2E FEHLGESCHLAGEN: ${e && e.stack ? e.stack : e}`);
} finally {
  cleanup();
}
console.log(`Laufzeit: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
process.exit(failed ? 1 : 0);
