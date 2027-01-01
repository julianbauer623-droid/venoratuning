/**
 * VenoraTuning – UI-Logik (E3 / E3 Pro BLE Studio)
 * Läuft vollständig im Browser (Bluefy / Web-Bluetooth). Keine externen Abhängigkeiten.
 */

import {
  OPTIONAL_SERVICES,
  REGION_PRESETS,
  buildSerialWithPrefix,
  describeSerialPrefix,
  parseHexOrBase64Key,
  decodeRideMode,
} from './protocol.js';
import { WebBluetoothLink, NinebotSession } from './ninebot.js';
import {
  readSn,
  readTelemetry,
  pollLive,
  runUnlock,
  runSport32,
  runSnWrite,
  isValidSerial,
  detectSpeedFactor,
  rawToKmh,
} from './tuning.js';
import { bytesToHex, hexToBytes, bytesToAscii, u16le } from './crypto.js';

// ---------------------------------------------------------------------------
// Konstanten & Storage
// ---------------------------------------------------------------------------

const DEPLOY_URL = 'https://venoratuning.duckdns.org/';
const BLUEFY_OPEN_URL = `bluefy://open?url=${encodeURIComponent(DEPLOY_URL)}`;

const LS = {
  model: 'venora.model',
  appKey: 'venora.appKey',
  boundMode: 'venora.boundMode',
  snBackup: 'venora.snBackup',
  manualSerial: 'venora.manualSerial',
  pairPwd: 'venora.pairPwd',
  v2pwd: (name) => `venora.v2pwd.${name || 'default'}`,
};

function lsGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key, value) {
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function loadStoredAppKey() {
  const hex = lsGet(LS.appKey);
  if (!hex) return null;
  try {
    return parseHexOrBase64Key(hex);
  } catch {
    return null;
  }
}

function saveStoredAppKey(bytes) {
  if (bytes && bytes.length === 16) lsSet(LS.appKey, bytesToHex(bytes));
}

function loadSnBackup() {
  try {
    const raw = lsGet(LS.snBackup);
    if (!raw) return null;
    const b = JSON.parse(raw);
    if (b && typeof b.original === 'string' && isValidSerial(b.original)) return b;
  } catch {
    // ignorieren
  }
  return null;
}

function saveSnBackup(backup) {
  lsSet(LS.snBackup, backup ? JSON.stringify(backup) : null);
}

function loadV2Password(name) {
  const hex = lsGet(LS.v2pwd(name));
  if (!hex || hex.length !== 32) return null;
  try {
    return hexToBytes(hex);
  } catch {
    return null;
  }
}

function saveV2Password(name, pwd) {
  if (pwd && pwd.length === 16) lsSet(LS.v2pwd(name), bytesToHex(pwd));
}

/** Seriennummer normalisieren: Großbuchstaben, nur A-Z/0-9, max. 14 Zeichen. */
function normalizeSerial(s) {
  return String(s || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 14);
}

function loadPairPwd() {
  const raw = lsGet(LS.pairPwd);
  if (!raw) return null;
  try {
    const b = parseHexOrBase64Key(raw);
    return b && b.length === 16 ? b : null;
  } catch {
    return null;
  }
}

function savePairPwd(bytes) {
  lsSet(LS.pairPwd, bytes && bytes.length === 16 ? bytesToHex(bytes) : null);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  model: 'E3',
  device: null,
  link: null,
  session: null,
  connected: false,
  busy: false,
  appKey: null,
  boundMode: false,
  pairPwd: null,
  telemetry: null,
  snOriginal: null,
  snCurrent: null,
  snBackup: null,
  pollTimer: null,
  polling: false,
  pollFails: 0,
  log: [],
  pairTimer: null,
  confirmResolve: null,
  pairPrompts: 0,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function getBluetooth() {
  return window.__VENORA_BLUETOOTH__ || (typeof navigator !== 'undefined' && navigator.bluetooth) || null;
}

function isBluefy() {
  return /Bluefy/i.test(navigator.userAgent || '');
}

/** Läuft die Seite in der nativen iOS-App (WKWebView mit CoreBluetooth-Brücke)? */
function isNativeApp() {
  return Boolean(window.__VENORA_IOSAPP__);
}

/** Bluetooth nutzbar? In der nativen App genügt die injizierte Brücke (kein HTTPS nötig). */
function bluetoothReady() {
  return Boolean(getBluetooth()) && (isNativeApp() || window.isSecureContext !== false);
}

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

function log(dir, text, hex = '') {
  const d = ['info', 'tx', 'rx', 'warn', 'error', 'ok'].includes(dir) ? dir : 'info';
  let line;
  if (d === 'tx' || d === 'rx') {
    line = `${d.toUpperCase()} ${hex}${text ? `  ${text}` : ''}`;
  } else {
    line = `${text}${hex ? `  ${hex}` : ''}`;
  }
  const entry = { t: Date.now(), dir: d, line };
  state.log.push(entry);
  let trimmed = false;
  if (state.log.length > 500) {
    state.log.shift();
    trimmed = true;
  }
  const view = $('#logView');
  if (view) {
    if (trimmed && view.firstChild) view.removeChild(view.firstChild);
    const div = document.createElement('div');
    div.className = `l-${d}`;
    const time = new Date(entry.t).toTimeString().slice(0, 8);
    div.textContent = `[${time}] ${line}`;
    view.appendChild(div);
    // Auto-Scroll nur, wenn der Nutzer bereits unten ist
    if (view.scrollHeight - view.scrollTop - view.clientHeight < 110) {
      view.scrollTop = view.scrollHeight;
    }
    const cnt = $('#logCount');
    if (cnt) cnt.textContent = String(state.log.length);
  }
}

function logAsText() {
  return state.log.map((e) => `[${new Date(e.t).toISOString().slice(11, 23)}] ${e.line}`).join('\n');
}

// ---------------------------------------------------------------------------
// Toasts & Bestätigungsdialog
// ---------------------------------------------------------------------------

function toast(msg, kind = 'info', ms = 3600) {
  const box = $('#toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast is-${kind}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'all .22s ease';
    setTimeout(() => el.remove(), 240);
  }, ms);
}

function confirmDialog({ title, html, okText = 'Fortfahren', cancelText = 'Abbrechen', danger = true }) {
  return new Promise((resolve) => {
    const modal = $('#confirmModal');
    $('#confirmTitle').textContent = title;
    $('#confirmBody').innerHTML = html;
    const okBtn = $('#confirmOk');
    const cancelBtn = $('#confirmCancel');
    okBtn.textContent = okText;
    cancelBtn.textContent = cancelText;
    okBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    modal.hidden = false;

    const cleanup = (val) => {
      modal.hidden = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      state.confirmResolve = null;
      resolve(val);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => {
      if (e.target === modal) cleanup(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(false);
    };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
    state.confirmResolve = cleanup;
  });
}

// ---------------------------------------------------------------------------
// Umgebung (HTTPS, Bluefy, Web Bluetooth)
// ---------------------------------------------------------------------------

function refreshEnvironment() {
  const banner = $('#envBanner');
  const title = $('#envBannerTitle');
  const text = $('#envBannerText');
  const topBtn = $('#bluefyOpenTop');
  const hint = $('#bluefyHint');
  const btn = $('#btnConnect');
  const secure = isNativeApp() || window.isSecureContext !== false;
  const hasBt = Boolean(getBluetooth());
  const bluefy = isBluefy();
  const nativeApp = isNativeApp();
  document.documentElement.classList.toggle('native-app', nativeApp);

  $('#bluefyOpen').href = BLUEFY_OPEN_URL;
  $('#bluefyOpenTop').href = BLUEFY_OPEN_URL;

  banner.classList.remove('banner-info', 'banner-warn', 'banner-danger', 'banner-ok');
  if (nativeApp) {
    // Native iOS-App: kein Bluefy, kein HTTPS-Hinweis, kein QR-Code nötig.
    hint.hidden = true;
    topBtn.hidden = true;
    if (!hasBt) {
      banner.hidden = false;
      banner.classList.add('banner-danger');
      title.textContent = 'Bluetooth-Brücke nicht geladen';
      text.textContent = 'Die native Bluetooth-Anbindung ist nicht verfügbar. Bitte die App schließen und neu starten.';
      if (btn) btn.disabled = true;
    } else {
      banner.hidden = true;
      if (btn) btn.disabled = state.busy;
    }
    updateButtonStates();
    return;
  }
  if (!secure) {
    banner.hidden = false;
    banner.classList.add('banner-danger');
    title.textContent = 'HTTPS erforderlich';
    text.textContent =
      'Bluefy erlaubt Web Bluetooth nur auf sicheren HTTPS-Seiten. Öffne https://venoratuning.duckdns.org – http:// funktioniert nicht.';
    topBtn.hidden = false;
    hint.hidden = false;
  } else if (!hasBt) {
    banner.hidden = false;
    banner.classList.add('banner-warn');
    title.textContent = 'Kein Web Bluetooth in diesem Browser';
    text.textContent =
      'iOS-Safari unterstützt kein Web Bluetooth. Öffne diese Seite in Bluefy auf dem iPhone – über den Button oder den QR-Code unten.';
    topBtn.hidden = false;
    hint.hidden = false;
  } else if (bluefy) {
    banner.hidden = false;
    banner.classList.add('banner-ok');
    title.textContent = 'Bluefy erkannt · Web Bluetooth aktiv';
    text.textContent = 'Sichere HTTPS-Verbindung. Wähle deinen Roller und tippe auf „Mit Roller verbinden“.';
    topBtn.hidden = true;
    hint.hidden = true;
  } else {
    banner.hidden = false;
    banner.classList.add('banner-info');
    title.textContent = 'Web Bluetooth verfügbar';
    text.textContent =
      'Auf dem iPhone brauchst du Bluefy. Öffne diese Seite dort über den Button oder den QR-Code unten – wichtig: über https://venoratuning.duckdns.org.';
    topBtn.hidden = false;
    hint.hidden = false;
  }

  if (btn) btn.disabled = !secure || !hasBt || state.busy;
  updateButtonStates();
}

function updateButtonStates() {
  const connected = state.connected;
  const busy = state.busy;
  const canBt = bluetoothReady();
  const set = (sel, disabled) => {
    const el = $(sel);
    if (el) el.disabled = disabled;
  };

  set('#btnConnect', busy || !canBt);
  set('#btnDisconnect', busy || !state.session);
  set('#btnRefresh', busy || !connected);
  set('#btnUnlock', busy || !connected);
  set('#btnSport32', busy || !connected);
  set('#btnSportRecheck', busy || !connected);
  set('#btnSportForce', busy || !connected);
  set('#btnRawRead', busy || !connected);
  set('#btnRawWriteNr', busy || !connected);
  set('#btnRawWriteAck', busy || !connected);
  set('#btnRawReadAfter', busy || !connected);
  $$('.model-btn').forEach((b) => {
    b.disabled = busy;
  });

  const snNew = getSelectedNewSn();
  const backup = state.snBackup;
  set('#btnSnWrite', busy || !connected || !isValidSerial(snNew) || snNew === state.snCurrent);
  const restoreBtn = $('#btnSnRestore');
  if (restoreBtn) {
    const canRestore = Boolean(backup && backup.original && backup.original !== state.snCurrent);
    restoreBtn.hidden = !backup || !backup.original;
    restoreBtn.disabled = busy || !connected || !canRestore;
  }
}

function setBusy(busy, connectLabel = null) {
  state.busy = busy;
  const label = $('#btnConnectLabel');
  if (label) {
    if (busy && !state.connected && connectLabel) label.textContent = connectLabel;
    else label.textContent = 'Mit Roller verbinden';
  }
  updateButtonStates();
}

function setConnBadge(kind, text) {
  const badge = $('#connBadge');
  if (!badge) return;
  badge.className = `badge badge-${kind}`;
  badge.innerHTML = `<i class="dot"></i>${esc(text)}`;
}

// ---------------------------------------------------------------------------
// Verbindungs-UI
// ---------------------------------------------------------------------------

function hideConnectedCards() {
  for (const sel of ['#dashCard', '#actionsCard', '#snCard']) {
    const el = $(sel);
    if (el) el.hidden = true;
  }
  const ci = $('#connInfo');
  if (ci) ci.hidden = true;
}

function showConnectedCards() {
  for (const sel of ['#dashCard', '#actionsCard', '#snCard']) {
    const el = $(sel);
    if (el) el.hidden = false;
  }
}

function resetConnectionUI() {
  stopPolling();
  state.session = null;
  state.link = null;
  state.device = null;
  state.connected = false;
  state.telemetry = null;
  hideConnectedCards();
  hidePairOverlay();
  setConnBadge('off', 'Getrennt');
  updateButtonStates();
}

function renderConnInfo(info) {
  if (!info) return;
  const s = state.session;
  let proto = 'Unbekannt';
  if (info.proto === 'classic') proto = 'Klassisch · NinebotCrypto (5A A5)';
  else if (info.proto === 'v2') proto = `Encryption2 · ${s && s.crypto && s.crypto.gen2 ? 'Gen2 (5A A5)' : 'Gen3 (5A B5)'}`;
  $('#ciProto').textContent = proto;
  $('#ciName').textContent = info.name || '–';
  $('#ciSerial').textContent = state.snCurrent || info.serial || '–';
  $('#ciEndpoint').textContent = info.endpoint || '–';
  const keyLabel =
    { gatt: 'GATT-Name (0x2A00)', manual: 'manuelle Seriennummer', advertised: 'Werbename', default: 'Standard' }[
      info.keySource
    ] || 'unbekannt';
  const ciKey = $('#ciKey');
  if (ciKey) ciKey.textContent = `${info.name || '–'} · ${keyLabel}`;
  $('#ciMode').textContent = info.appKeyMode ? 'App-Key-Modus (Quelle 0x3E)' : 'Pairing-Modus (Power-Knopf)';
  const ci = $('#connInfo');
  ci.hidden = false;
}

// ---------------------------------------------------------------------------
// Pairing-Overlay
// ---------------------------------------------------------------------------

function showPairOverlay({ serial = '', timeoutMs = 60000, mode = 'classic' } = {}) {
  clearInterval(state.pairTimer);
  state.pairTimer = null;
  const ov = $('#pairOverlay');
  const serialEl = $('#pairSerial');
  if (serial) {
    serialEl.hidden = false;
    serialEl.textContent = `SN ${serial}`;
  } else {
    serialEl.hidden = true;
  }
  $('#pairText').innerHTML =
    mode === 'v2'
      ? 'Drücke <strong>jetzt einmal kurz</strong> den Power-Knopf am Roller, um das neue Pairing-Passwort zu bestätigen.'
      : 'Drücke <strong>jetzt einmal kurz</strong> den Power-Knopf am Roller, damit die Verbindung bestätigt wird.';
  $('#pairHint').textContent =
    'Warte auf Bestätigung des Rollers … Das Fenster schließt sich automatisch, sobald die Verbindung bestätigt ist.';
  const total = Math.max(1000, Number(timeoutMs) || 60000);
  const start = Date.now();
  const tick = () => {
    const left = Math.max(0, total - (Date.now() - start));
    $('#pairCountdown').textContent = String(Math.ceil(left / 1000));
    const bar = $('#pairBar');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, (left / total) * 100))}%`;
    if (left <= 0) {
      clearInterval(state.pairTimer);
      state.pairTimer = null;
    }
  };
  tick();
  state.pairTimer = setInterval(tick, 200);
  ov.hidden = false;
}

function hidePairOverlay() {
  clearInterval(state.pairTimer);
  state.pairTimer = null;
  const ov = $('#pairOverlay');
  if (ov) ov.hidden = true;
}

// ---------------------------------------------------------------------------
// Verbinden / Trennen
// ---------------------------------------------------------------------------

/**
 * WICHTIG: requestDevice wird als allererste Aktion (ohne vorheriges await) im Tap-Handler
 * aufgerufen, damit Bluefy/iOS die Nutzer-Geste sicher erkennt.
 */
async function handleConnectClick() {
  if (state.busy) return;
  const bt = getBluetooth();
  if (!bt) {
    toast(
      isNativeApp()
        ? 'Bluetooth ist nicht verfügbar. Bitte die App neu starten.'
        : 'Web Bluetooth ist nicht verfügbar. Bitte in Bluefy über HTTPS öffnen.',
      'err',
      5000
    );
    return;
  }
  if (!isNativeApp() && window.isSecureContext === false) {
    toast('HTTPS erforderlich: Bitte https://venoratuning.duckdns.org in Bluefy öffnen.', 'err', 5000);
    return;
  }

  let device;
  try {
    device = await bt.requestDevice({
      acceptAllDevices: true,
      optionalServices: OPTIONAL_SERVICES,
    });
  } catch (e) {
    if (e && (e.name === 'NotFoundError' || e.name === 'AbortError')) {
      log('info', 'Geräteauswahl abgebrochen (kein Gerät gewählt).');
      return;
    }
    log('error', `Bluetooth-Geräteauswahl fehlgeschlagen: ${e && e.message ? e.message : e}`);
    toast(
      isNativeApp()
        ? 'Bluetooth-Auswahl fehlgeschlagen. Ist Bluetooth aktiv und die Berechtigung erteilt?'
        : 'Bluetooth-Auswahl fehlgeschlagen. Ist Bluetooth aktiv und Bluefy berechtigt?',
      'err',
      5000
    );
    return;
  }
  if (!device) return;
  await connectToDevice(device);
}

async function connectToDevice(device) {
  const errBox = $('#connectError');
  if (errBox) errBox.hidden = true;

  setBusy(true, 'Verbinde …');
  setConnBadge('busy', 'Verbinde …');
  hideConnectedCards();

  const link = new WebBluetoothLink(device);
  link.onDisconnect = () => {
    log('warn', 'GATT-Verbindung zum Roller wurde getrennt.');
    if (state.link !== link) return;
    state.connected = false;
    if (state.session) state.session.authenticated = false;
    if (state.busy) {
      log('info', 'Trennung während laufender Aktion – die Aktion prüft die Verbindung selbst.');
      return;
    }
    stopPolling();
    setConnBadge('err', 'Getrennt');
    hideConnectedCards();
    updateButtonStates();
    toast('Verbindung zum Roller getrennt.', 'warn');
  };

  // Verbindungsoptionen: manuelle Seriennummer (Schlüssel, falls GATT-Name 0x2A00 nicht lesbar ist)
  // und optionales Pairing-Passwort der Segway-App (wenn der Roller noch an die App gebunden ist).
  const connOpts = getConnOptsFromUI();
  if (connOpts.serialRaw && !connOpts.manualSerial) {
    log('warn', `Manuelle Seriennummer „${connOpts.serialRaw}“ ist ungültig (14 Zeichen nötig) und wird ignoriert.`);
  }
  if (connOpts.manualSerial) log('info', `Manuelle Seriennummer aktiv: ${connOpts.manualSerial} (Schlüssel-Kandidat vor dem GATT-Namen).`);
  if (connOpts.pairingPassword) log('info', 'Pairing-Passwort (Eingabe) wird bei gespeichertem Pairing verwendet.');

  // Encryption2-Passwort pro Gerät (Web-Bluetooth-ID ist pro Origin stabil und eindeutiger als der Name)
  const v2StoreKey = device.id || device.name || 'default';
  const session = new NinebotSession(link, {
    log,
    appKey: state.appKey,
    boundToApp: Boolean(state.boundMode && state.appKey),
    savedAppKey: loadStoredAppKey(),
    savedV2Password: loadV2Password(v2StoreKey),
    pairingPassword: connOpts.pairingPassword || null,
    manualSerial: connOpts.manualSerial || '',
    onV2Password: (pwd) => saveV2Password(v2StoreKey, pwd),
    onClassicAppKey: (key) => saveStoredAppKey(key),
    onPairPrompt: (info) => {
      state.pairPrompts++;
      showPairOverlay(info);
    },
    onPairDone: (info) => {
      hidePairOverlay();
      if (info && info.ok === false) {
        log('warn', 'Pairing wurde nicht bestätigt – teste Session-Schlüssel.');
      }
    },
    pairTimeoutMs: 60000,
  });

  state.device = device;
  state.link = link;
  state.session = session;
  state.snOriginal = null;

  try {
    const info = await session.connect();
    state.connected = true;
    state.link = link;
    setConnBadge('on', 'Verbunden');
    log('ok', `Verbunden: ${info.proto === 'classic' ? 'Klassisch' : 'Encryption2'} über ${info.endpoint} · Name „${info.name}“.`);
    renderConnInfo(info);
    showConnectedCards();
    toast('Roller verbunden!', 'ok');
    await refreshAll();
    startPolling();
  } catch (e) {
    const msg = (e && e.message) || String(e);
    log('error', `Verbindung fehlgeschlagen: ${msg}`);
    setConnBadge('off', 'Getrennt');
    if (errBox) {
      errBox.hidden = false;
      errBox.className = 'result is-fail';
      errBox.innerHTML = `<strong>Verbindung fehlgeschlagen</strong><span>${esc(msg)}</span>`;
    }
    toast('Verbindung fehlgeschlagen – Details siehe Fehlermeldung und Log.', 'err', 5000);
    try {
      await session.disconnect();
    } catch {
      // egal
    }
    state.session = null;
    state.link = null;
    state.device = null;
    state.connected = false;
    hideConnectedCards();
  } finally {
    hidePairOverlay();
    // Wenn der GATT-Name (0x2A00) eine gültige Seriennummer war, als manuelle Option vormerken –
    // so klappt das nächste Verbinden auch dann, wenn der GATT-Name einmal nicht lesbar ist.
    const gn = String((session.transportInfo && session.transportInfo.gattName) || '').trim().toUpperCase();
    const serialInput = $('#manualSerialInput');
    if (serialInput && isValidSerial(gn) && !normalizeSerial(serialInput.value)) {
      serialInput.value = gn;
      lsSet(LS.manualSerial, gn);
    }
    updateConnOptsStatus();
    setBusy(false);
    refreshEnvironment();
    updateButtonStates();
  }
}

async function handleDisconnectClick() {
  if (state.busy) return;
  const session = state.session;
  if (!session) return;
  setBusy(true);
  try {
    await session.disconnect();
    log('info', 'Verbindung auf Wunsch getrennt.');
  } catch (e) {
    log('warn', `Trennen mit Hinweis: ${e.message}`);
  }
  resetConnectionUI();
  setBusy(false);
  refreshEnvironment();
  toast('Verbindung getrennt.', 'info');
}

// ---------------------------------------------------------------------------
// Telemetrie & Dashboard
// ---------------------------------------------------------------------------

function setTile(id, value, sub = null) {
  const el = $(id);
  if (el) el.textContent = value == null || value === '' ? '–' : String(value);
  if (sub != null) {
    const subEl = $(`${id}Sub`);
    if (subEl) subEl.textContent = sub;
  }
}

function renderDashboard() {
  const t = state.telemetry || {};
  const factor = detectSpeedFactor([t.sGear, t.gearSR, t.gearSRMax]);

  setTile('#tBattery', t.battery != null ? `${t.battery}%` : '–', 'MCU 0xB4 / BMS');
  const modeEl = $('#tMode');
  const tileMode = $('#tileMode');
  if (t.modeInfo) {
    modeEl.textContent = t.modeInfo.short === '?' ? `${t.mode}` : t.modeInfo.short;
    $('#tModeSub').textContent = `${t.modeInfo.isSport ? 'Sport' : t.modeInfo.label} · 0x75=${t.mode}`;
    tileMode.classList.toggle('is-sport', Boolean(t.modeInfo.isSport));
  } else {
    modeEl.textContent = '–';
    $('#tModeSub').textContent = '0x75 nicht gelesen';
    tileMode.classList.remove('is-sport');
  }

  if (t.sGear != null) setTile('#tSLimit', `${rawToKmh(t.sGear, factor)} km/h`, `Rohwert ${t.sGear} · Faktor ×${factor}`);
  else setTile('#tSLimit', '–', 'nicht gelesen');

  if (t.gearSR != null) setTile('#tGear', `${rawToKmh(t.gearSR, factor)} km/h`, `Rohwert ${t.gearSR} · Max ${t.gearSRMax ?? '–'}`);
  else setTile('#tGear', '–', `Max 0x6D: ${t.gearSRMax ?? '–'}`);

  setTile('#tSpeed', t.speedKmh != null ? t.speedKmh.toFixed(1) : '–', 'km/h · 0xB5');
  setTile('#tRange', t.rangeKm != null ? t.rangeKm : '–', 'km · 0x25');
  setTile('#tMileage', t.mileageKm != null ? t.mileageKm : '–', 'km · 0xB7');
  setTile('#tTemp', t.tempC != null ? t.tempC : '–', '°C · 0x3E');

  const err = t.errorCode;
  const warn = t.warnCode;
  const hasErr = (err != null && err !== 0) || (warn != null && warn !== 0);
  setTile('#tErr', err != null || warn != null ? `${err ?? 0} / ${warn ?? 0}` : '–', 'Fehler / Warnung');
  $('#tileErr').classList.toggle('is-warn', hasErr);

  const fw = [t.fwCtrl ? `ESC ${t.fwCtrl}` : null, t.fwBms ? `BMS ${t.fwBms}` : null, t.fwBle ? `BLE ${t.fwBle}` : null]
    .filter(Boolean)
    .join(' · ');
  const reg = state.snCurrent ? describeSerialPrefix(state.snCurrent) : null;
  const regTxt = reg && reg.name ? `${state.snCurrent} (${reg.name})` : state.snCurrent || '–';
  $('#dashMeta').textContent = `${fw || 'Firmware n. gelesen'} · SN ${regTxt}`;
}

function renderLive(live) {
  if (!live) return;
  const t = state.telemetry || {};
  // Nur gelesene Werte übernehmen; vorherige Werte behalten, wenn eine Abfrage null liefert.
  for (const k of ['battery', 'mode', 'modeInfo', 'sGear', 'gearSR', 'gearSRMax', 'speedKmh', 'errorCode']) {
    if (live[k] !== undefined && live[k] !== null) t[k] = live[k];
  }
  state.telemetry = t;
  renderDashboard();
}

function applyTelemetry(t) {
  state.telemetry = { ...(state.telemetry || {}), ...t };
  renderDashboard();
}

async function refreshTelemetryOnly() {
  if (!state.session || !state.connected) return;
  try {
    const t = await readTelemetry(state.session);
    applyTelemetry(t);
  } catch (e) {
    log('warn', `Telemetrie konnte nicht aktualisiert werden: ${e.message}`);
  }
}

async function refreshAll() {
  if (!state.session || !state.connected) return;
  // Nach einem Reconnect (z. B. Neustart nach Unlock) alle Karten sicherstellen
  if (state.session.authenticated) showConnectedCards();
  // Seriennummer
  try {
    const sn = await readSn(state.session);
    if (sn) {
      state.snCurrent = sn;
      if (!state.snOriginal) state.snOriginal = sn;
      const backup = loadSnBackup();
      if (!backup) {
        state.snBackup = { original: sn, changedTo: null, savedAt: Date.now() };
        saveSnBackup(state.snBackup);
      } else {
        state.snBackup = backup;
      }
    }
  } catch (e) {
    log('warn', `Seriennummer konnte nicht gelesen werden: ${e.message}`);
  }
  renderSnSection();
  await refreshTelemetryOnly();
  renderConnInfo(state.session.getConnectionInfo());
}

function startPolling() {
  stopPolling();
  state.pollFails = 0;
  state.pollTimer = setInterval(pollTick, 2600);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  state.polling = false;
}

async function pollTick() {
  if (!state.session || !state.connected || state.busy || state.polling) return;
  if (document.visibilityState === 'hidden') return;
  state.polling = true;
  try {
    const live = await pollLive(state.session);
    if (!state.connected) return;
    const any = Object.entries(live).some(([k, v]) => k !== 'modeInfo' && v !== null && v !== undefined);
    if (!any) {
      state.pollFails++;
      if (state.pollFails === 3) log('warn', 'Mehrere Statusabfragen ohne Antwort – Verbindung ggf. instabil (Roller im Standby?).');
      return;
    }
    state.pollFails = 0;
    renderLive(live);
  } catch {
    state.pollFails++;
  } finally {
    state.polling = false;
  }
}

// ---------------------------------------------------------------------------
// Aktionen: Unlock / Sport 32
// ---------------------------------------------------------------------------

const STEP_ICONS = { ok: '✓', fail: '✕', warn: '!', info: 'i', skip: '–', busy: '…' };

function renderSteps(listEl, steps) {
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!steps || !steps.length) {
    listEl.hidden = true;
    return;
  }
  for (const s of steps) {
    const li = document.createElement('li');
    li.className = `st-${s.status || 'info'}`;
    const ico = document.createElement('span');
    ico.className = 'st-ico';
    ico.textContent = STEP_ICONS[s.status] || '•';
    const body = document.createElement('span');
    const label = document.createElement('span');
    label.className = 'st-label';
    label.textContent = s.label || '';
    const detail = document.createElement('span');
    detail.className = 'st-detail';
    detail.textContent = s.detail || '';
    body.appendChild(label);
    body.appendChild(detail);
    li.appendChild(ico);
    li.appendChild(body);
    listEl.appendChild(li);
  }
  listEl.hidden = false;
}

function setBusyResult(html) {
  const box = $('#actionResult');
  box.hidden = false;
  box.className = 'result is-busy';
  box.innerHTML = html;
  const steps = $('#actionSteps');
  steps.innerHTML = '';
  steps.hidden = true;
}

function setFinalResult(ok, title, detail) {
  const box = $('#actionResult');
  box.hidden = false;
  box.className = `result ${ok ? 'is-ok' : 'is-fail'}`;
  box.innerHTML = `<strong>${esc(title)}</strong><span>${esc(detail)}</span>`;
}

async function handleUnlock() {
  if (state.busy || !state.session || !state.connected) return;
  setBusy(true);
  $('#sportModeHelp').hidden = true;
  setBusyResult('<strong>Unlock läuft …</strong><span id="actionLive">Unlock-Befehl (0x71) wird an den Motorcontroller gesendet …</span>');
  const stepsEl = $('#actionSteps');

  try {
    const res = await runUnlock(state.session, {
      onStep: (_s, all) => renderSteps(stepsEl, all),
      onEvent: (ev) => {
        const live = $('#actionLive');
        if (!live) return;
        if (ev.type === 'unlockWait') live.textContent = 'Warte auf Reaktion des Rollers (Neustart möglich) …';
        if (ev.type === 'reconnectProgress') live.textContent = `Roller startet neu – Wiederverbindung ${ev.attempt}/${ev.attempts} …`;
      },
      reconnectAttempts: 10,
      reconnectDelayMs: 800,
    });
    renderSteps(stepsEl, res.steps);
    const last = res.steps[res.steps.length - 1];
    if (res.success) {
      setFinalResult(true, 'Unlock abgeschlossen', last ? last.detail : 'Unlock-Befehl gesendet.');
    } else {
      setFinalResult(false, 'Unlock nicht bestätigt', last ? last.detail : 'Unlock-Befehl konnte nicht bestätigt werden.');
    }
    if (state.session && state.session.authenticated) {
      state.connected = true;
      setConnBadge('on', 'Verbunden');
      await refreshAll();
      startPolling();
      toast(res.success ? 'Roller entsperrt.' : 'Unlock nicht bestätigt – siehe Details.', res.success ? 'ok' : 'err');
    } else {
      state.connected = false;
      state.session = null;
      resetConnectionUI();
      toast('Verbindung getrennt. Bitte in Bluefy erneut verbinden.', 'warn', 5000);
    }
  } catch (e) {
    log('error', `Unlock-Fehler: ${e.message}`);
    setFinalResult(false, 'Unlock fehlgeschlagen', e.message);
    toast('Unlock fehlgeschlagen.', 'err');
  } finally {
    setBusy(false);
  }
}

async function handleSport32({ force = false } = {}) {
  if (state.busy || !state.session || !state.connected) return;
  setBusy(true);
  $('#sportModeHelp').hidden = true;
  setBusyResult('<strong>Sport · 32 km/h wird vorbereitet …</strong><span id="actionLive">Fahrmodus und Geschwindigkeitsregister werden gelesen …</span>');
  const stepsEl = $('#actionSteps');

  try {
    const res = await runSport32(state.session, {
      targetKmh: 32,
      allowNonSport: force,
      onStep: (s, all) => {
        renderSteps(stepsEl, all);
        const live = $('#actionLive');
        if (live) live.textContent = s.label ? `${s.label} …` : 'Läuft …';
      },
    });
    renderSteps(stepsEl, res.steps);

    if (res.stage === 'mode') {
      const box = $('#actionResult');
      box.hidden = false;
      box.className = 'result is-warn';
      box.innerHTML =
        '<strong>Sport-Modus nicht aktiv</strong><span>Bitte am Roller den Power-Knopf zweimal kurz drücken, bis „S“ im Display erscheint – dann erneut prüfen.</span>';
      $('#sportModeHelp').hidden = false;
      $('#sportModeHelp').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      toast('Bitte zuerst den Sport-Modus am Roller wählen.', 'warn', 4500);
      return;
    }

    const last = res.steps[res.steps.length - 1];
    if (res.success && res.viaRegion) {
      setFinalResult(
        true,
        '32 km/h über US-Region aktiv',
        `Seriennummer ${res.serial} = US-Region ✓ · Sport-Modus bestätigt (0x75 = 2) ✓. Die Geschwindigkeitsregister (0x64 = ${res.readback.sGear ?? '–'}, 0x6F = ${res.readback.gearSR ?? '–'}, 0x94 = ${res.readback.maxSpeed94 ?? '–'}) sind auf dem E3 schreibgeschützt und wurden nicht verändert – 32 km/h kommen aus der US-Region/Firmware. Die reale Endgeschwindigkeit zeigt sich bei einer Fahrt.`
      );
      toast('US-Region aktiv – 32 km/h im Sport-Modus freigegeben.', 'ok', 5000);
    } else if (res.success) {
      setFinalResult(
        true,
        '32 km/h im Sport-Modus gesetzt & bestätigt',
        `Register 0x64 = ${res.readback.sGear}, 0x6F = ${res.readback.gearSR}${res.readback.maxSpeed94 != null ? `, 0x94 = ${res.readback.maxSpeed94}` : ''} (Zielwert ${res.targetRaw}, Faktor ×${res.factor}) – per frischem Readback bestätigt. Hinweis: Die reale Endgeschwindigkeit hängt zusätzlich von Firmware/Region (VCU) ab und zeigt sich erst bei einer Fahrt.`
      );
      toast('32 km/h im Sport-Modus gesetzt und bestätigt.', 'ok', 4500);
    } else if (force) {
      const box = $('#actionResult');
      box.hidden = false;
      box.className = 'result is-fail';
      box.innerHTML = `<strong>Erfolg NICHT bestätigt (ohne Sport-Modus)</strong><span>${esc(last ? last.detail : 'Mindestens ein Register wurde nicht wie gewünscht bestätigt.')}</span>`;
      toast('Nicht vollständig bestätigt – Details siehe Schritte.', 'err', 4500);
    } else {
      setFinalResult(
        false,
        res.viaRegion ? 'Sport-Modus nicht aktiv' : '32 km/h per BLE nicht möglich (E3 schreibgeschützt)',
        last ? last.detail : 'Mindestens ein Register wurde nicht wie gewünscht bestätigt.'
      );
      toast('Nicht bestätigt – Details und Ursache siehe Schritte.', 'err', 5000);
    }
  } catch (e) {
    log('error', `Sport-32-Fehler: ${e.message}`);
    setFinalResult(false, 'Aktion fehlgeschlagen', e.message);
    toast('Aktion fehlgeschlagen.', 'err');
  } finally {
    await refreshTelemetryOnly().catch(() => {});
    setBusy(false);
  }
}

async function handleForceSportPrompt() {
  if (state.busy || !state.connected) return;
  const ok = await confirmDialog({
    title: 'Ohne Sport-Modus schreiben?',
    html:
      '<p>Der Roller befindet sich nicht im Sport-Modus. Die Register für das S-Gang-Limit werden trotzdem geschrieben und per Readback geprüft – der Erfolg wird ohne Sport-Modus aber <strong>nicht bestätigt</strong>.</p>' +
      '<p>Empfohlen: Abbrechen, am Roller den Power-Knopf zweimal drücken („S“ im Display), dann „Erneut prüfen“.</p>',
    okText: 'Trotzdem schreiben',
  });
  if (ok) await handleSport32({ force: true });
}

// ---------------------------------------------------------------------------
// Seriennummer / Region
// ---------------------------------------------------------------------------

function currentModelVariants() {
  const group = REGION_PRESETS[state.model] || REGION_PRESETS.E3;
  return group.variants;
}

function populateSnPresets() {
  const sel = $('#snTargetPreset');
  if (!sel) return;
  const variants = currentModelVariants();
  const prev = sel.value;
  sel.innerHTML = '';
  for (const v of variants) {
    const opt = document.createElement('option');
    opt.value = v.code;
    opt.textContent = v.name;
    sel.appendChild(opt);
  }
  const custom = document.createElement('option');
  custom.value = 'CUSTOM';
  custom.textContent = 'Eigenes Präfix (4 Zeichen) …';
  sel.appendChild(custom);
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  toggleSnCustomVisibility();
}

function toggleSnCustomVisibility() {
  const sel = $('#snTargetPreset');
  const wrap = $('#snCustomWrap');
  if (!sel || !wrap) return;
  wrap.hidden = sel.value !== 'CUSTOM';
}

function getSelectedPrefix() {
  const sel = $('#snTargetPreset');
  if (!sel || !sel.value) return '';
  if (sel.value === 'CUSTOM') {
    const raw = ($('#snCustomPrefix').value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    $('#snCustomPrefix').value = raw;
    return raw;
  }
  const v = currentModelVariants().find((x) => x.code === sel.value);
  return v ? v.prefix : '';
}

function getSelectedNewSn() {
  if (!state.snCurrent || !isValidSerial(state.snCurrent)) return '';
  const prefix = getSelectedPrefix();
  if (prefix.length !== 4) return '';
  return buildSerialWithPrefix(state.snCurrent, prefix);
}

function updateSnPreview() {
  const preview = $('#snPreview');
  const hint = $('#snPrefixHint');
  const btn = $('#btnSnWrite');
  const sn = getSelectedNewSn();
  if (!state.snCurrent) {
    preview.textContent = '–';
    hint.textContent = 'Seriennummer wurde noch nicht gelesen.';
    if (btn) btn.dataset.sn = '';
    updateButtonStates();
    return;
  }
  if (!sn) {
    preview.textContent = '–';
    hint.textContent = 'Bitte ein gültiges 4-stelliges Präfix eingeben (A–Z, 0–9).';
    if (btn) btn.dataset.sn = '';
    updateButtonStates();
    return;
  }
  preview.textContent = sn;
  if (btn) btn.dataset.sn = sn;
  const desc = describeSerialPrefix(sn);
  let prefixTxt = '';
  if (sn === state.snCurrent) prefixTxt = 'Entspricht bereits der aktuellen Seriennummer.';
  else if (desc && desc.note) prefixTxt = `${desc.name} – ${desc.note}.`;
  else prefixTxt = `${desc ? desc.name : 'Regionsvariante'} (Funktion firmwareabhängig).`;
  hint.textContent = `${prefixTxt} Nur die ersten 4 Zeichen ändern sich; Zeichen 5–14 bleiben erhalten.`;
  updateButtonStates();
}

function renderSnSection() {
  const cur = $('#snCurrent');
  const region = $('#snRegion');
  if (cur) cur.textContent = state.snCurrent || '–';
  if (region) {
    const desc = state.snCurrent ? describeSerialPrefix(state.snCurrent) : null;
    region.textContent = desc ? desc.name : 'unbekannt';
    region.className = `pill ${desc && desc.code === 'DE' ? 'pill-warn' : desc && desc.code === 'US' ? 'pill-cyan' : ''}`;
  }

  // Backup-Info
  const backup = state.snBackup;
  const info = $('#snBackupInfo');
  if (backup && backup.original) {
    const when = backup.savedAt ? new Date(backup.savedAt).toLocaleString('de-DE') : '';
    info.hidden = false;
    info.textContent = `Original-SN-Backup: ${backup.original}${backup.changedTo ? ` · zuletzt geschrieben: ${backup.changedTo}` : ''}${when ? ` · gespeichert ${when}` : ''}`;
  } else {
    info.hidden = true;
  }

  populateSnPresets();
  updateSnPreview();
}

async function doSnWrite(newSn, { restore = false } = {}) {
  if (state.busy || !state.session || !state.connected) return;
  setBusy(true);
  const resBox = $('#snResult');
  const stepsEl = $('#snSteps');
  resBox.hidden = false;
  resBox.className = 'result is-busy';
  resBox.innerHTML = `<strong>${restore ? 'Original-SN wird wiederhergestellt …' : 'Seriennummer wird geschrieben …'}</strong><span>Schreibversuche und Readback laufen …</span>`;
  stepsEl.innerHTML = '';
  stepsEl.hidden = true;

  try {
    const res = await runSnWrite(state.session, newSn, {
      onStep: (_s, all) => renderSteps(stepsEl, all),
    });
    renderSteps(stepsEl, res.steps);
    const last = res.steps[res.steps.length - 1];
    state.snCurrent = res.finalSn || state.snCurrent;
    if (res.original && !state.snOriginal) state.snOriginal = res.original;

    if (res.success) {
      if (!state.snBackup || !state.snBackup.original) {
        state.snBackup = { original: res.original || res.target, changedTo: res.target, savedAt: Date.now() };
      } else {
        state.snBackup = { ...state.snBackup, changedTo: res.target };
      }
      saveSnBackup(state.snBackup);
      resBox.className = 'result is-ok';
      resBox.innerHTML = `<strong>${restore ? 'Original-SN wiederhergestellt ✓' : 'Seriennummer geändert ✓'}</strong><span>${esc(
        last ? last.detail : `Readback: ${res.finalSn}`
      )}</span>`;
      toast(restore ? 'Original-SN wiederhergestellt.' : `SN-Region geändert: ${res.finalSn}`, 'ok', 4200);
      log('ok', `Seriennummer per Readback bestätigt: ${res.original || '?'} → ${res.finalSn}`);
    } else {
      resBox.className = 'result is-fail';
      resBox.innerHTML = `<strong>${restore ? 'Wiederherstellung abgelehnt' : 'SN-Änderung abgelehnt – kein Erfolg'}</strong><span>${esc(
        last ? last.detail : 'Readback unverändert.'
      )}</span>`;
      toast('Roller hat das Schreiben der SN abgelehnt (Readback unverändert).', 'err', 4500);
    }
    await refreshAll();
  } catch (e) {
    log('error', `SN-Schreibfehler: ${e.message}`);
    resBox.className = 'result is-fail';
    resBox.innerHTML = `<strong>SN-Schreibvorgang fehlgeschlagen</strong><span>${esc(e.message)}</span>`;
    toast('SN-Schreibvorgang fehlgeschlagen.', 'err');
  } finally {
    setBusy(false);
    updateSnPreview();
  }
}

async function handleSnWriteClick() {
  if (state.busy || !state.connected) return;
  const newSn = getSelectedNewSn();
  const orig = state.snCurrent || '';
  if (!isValidSerial(newSn)) {
    toast('Bitte zuerst ein gültiges 4-stelliges Präfix wählen.', 'warn');
    return;
  }
  if (newSn === orig) {
    toast('Die neue Seriennummer entspricht bereits der aktuellen.', 'info');
    return;
  }
  const desc = describeSerialPrefix(newSn);
  const ok = await confirmDialog({
    title: 'Seriennummer ändern?',
    html:
      '<p>Die Region der Seriennummer wird geändert. Die Zeichen 5–14 (individuelle Kennung) bleiben erhalten.</p>' +
      `<div class="sn-compare"><span class="old">Alt: ${esc(orig)}</span><span class="new">Neu: ${esc(newSn)}</span></div>` +
      `<p>Zielvariante: <strong>${esc(desc ? desc.name : newSn.slice(0, 4))}</strong>.</p>` +
      '<p class="warn-line">Nur auf Privatgelände! Eine Änderung der Region kann die Betriebserlaubnis und den Versicherungsschutz berühren. Stock-Firmware lehnt das Schreiben häufig ab; jeder Versuch wird per Readback geprüft und ehrlich angezeigt.</p>',
    okText: 'SN schreiben',
  });
  if (ok) await doSnWrite(newSn);
}

async function handleSnRestoreClick() {
  if (state.busy || !state.connected) return;
  const backup = state.snBackup;
  if (!backup || !backup.original) {
    toast('Kein Original-SN-Backup vorhanden.', 'warn');
    return;
  }
  if (backup.original === state.snCurrent) {
    toast('Die Original-Seriennummer ist bereits aktiv.', 'info');
    return;
  }
  const ok = await confirmDialog({
    title: 'Original-SN wiederherstellen?',
    html:
      `<p>Es wird versucht, die ursprüngliche Seriennummer wiederherzustellen:</p>` +
      `<div class="sn-compare"><span class="old">Aktuell: ${esc(state.snCurrent || '–')}</span><span class="new">Original: ${esc(backup.original)}</span></div>` +
      '<p class="warn-line">Auch hier wird jeder Schreibversuch exakt per Readback geprüft. Ein Roller-Neustart kann nötig sein.</p>',
    okText: 'Wiederherstellen',
  });
  if (ok) await doSnWrite(backup.original, { restore: true });
}

// ---------------------------------------------------------------------------
// Diagnose: Raw-Register
// ---------------------------------------------------------------------------

function rawLog(line) {
  const out = $('#rawOut');
  if (!out) return;
  if (out.textContent.startsWith('Noch keine Diagnose')) out.textContent = '';
  out.textContent += `${line}\n`;
  out.scrollTop = out.scrollHeight;
}

function parseHexByte(str, label) {
  const clean = String(str || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{1,2}$/.test(clean)) throw new Error(`${label}: bitte 1–2 Hex-Zeichen (z. B. 20).`);
  return parseInt(clean, 16);
}

function describeBytes(raw) {
  const hex = bytesToHex(raw);
  const ascii = bytesToAscii(raw, 0, raw.length).replace(/[^\x20-\x7E]/g, '.');
  let extra = '';
  if (raw.length >= 2) extra += ` · u16 LE: ${u16le(raw)}`;
  return `Hex: ${hex || '–'} · ASCII: ${ascii || '–'}${extra}`;
}

function handleRawRead() {
  if (!state.session || !state.connected) return;
  try {
    const board = parseHexByte($('#rawBoard').value, 'Board');
    const index = parseHexByte($('#rawIndex').value, 'Index');
    const lenRaw = parseInt(String($('#rawLen').value || '2').trim(), 10);
    if (!Number.isFinite(lenRaw) || lenRaw < 1 || lenRaw > 64) throw new Error('Länge: bitte 1–64 Bytes.');
    doRawRead(board, index, lenRaw);
  } catch (e) {
    rawLog(`✕ ${e.message}`);
  }
}

async function doRawRead(board, index, len) {
  const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
  rawLog(`→ READ Board 0x${hex2(board)} · Index 0x${hex2(index)} · Länge ${len} …`);
  try {
    const raw = await state.session.readReg(board, index, len, { timeoutMs: 2500, retries: 1 });
    rawLog(`✓ Antwort (${raw.length} B): ${describeBytes(raw)}`);
    log('info', `Raw-Read 0x${hex2(board)}/0x${hex2(index)} (${len} B): ${bytesToHex(raw)}`);
  } catch (e) {
    rawLog(`✕ Lesen fehlgeschlagen: ${e.message}`);
    log('warn', `Raw-Read 0x${hex2(board)}/0x${hex2(index)} fehlgeschlagen: ${e.message}`);
  }
}

async function handleRawWrite(mode) {
  if (!state.session || !state.connected) return;
  try {
    const board = parseHexByte($('#rawBoard').value, 'Board');
    const index = parseHexByte($('#rawIndex').value, 'Index');
    const clean = String($('#rawWriteHex').value || '').replace(/0x/gi, '').replace(/[\s:_,-]/g, '');
    if (!clean || !/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0) {
      throw new Error('Schreibwert: bitte Hex-Bytes mit gerader Stellenzahl eingeben (z. B. 20 00).');
    }
    const bytes = hexToBytes(clean);
    const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
    rawLog(`→ WRITE (${mode === 'ack' ? 'cmd 0x02 mit ACK' : 'cmd 0x03 writeNR'}) 0x${hex2(board)}/0x${hex2(index)} ← ${bytesToHex(bytes)} …`);
    await state.session.writeReg(board, index, bytes, { mode, settleMs: 220 });
    rawLog('✓ Senden abgeschlossen – lese zur Kontrolle zurück …');
    await doRawRead(board, index, Math.max(2, bytes.length));
  } catch (e) {
    rawLog(`✕ Schreiben fehlgeschlagen: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// App-Key
// ---------------------------------------------------------------------------

function updateKeyStatus() {
  const el = $('#keyStatus');
  if (!el) return;
  if (!state.appKey) {
    el.textContent = `Kein App-Key geladen. Modus: ${state.boundMode ? 'App-Key-Modus angefordert (benötigt Schlüssel!)' : 'normales Pairing mit Power-Knopf'}. Gespeicherter Pairing-Schlüssel: ${loadStoredAppKey() ? 'vorhanden' : 'keiner'}.`;
    return;
  }
  const hex = bytesToHex(state.appKey);
  el.textContent = `App-Key aktiv: 16 Byte (${hex.slice(0, 8)}…${hex.slice(-4)}). Modus: ${
    state.boundMode ? 'App-Key-Modus (Quelle 0x3E, kein PING)' : 'Pairing-Modus (App-Key wird als Kandidat genutzt)'
  }. Wirkt bei der nächsten Verbindung.`;
}

function applyAppKeyFromUI({ silent = false } = {}) {
  const raw = ($('#appKeyInput').value || '').trim();
  state.boundMode = Boolean($('#chkBoundMode').checked);
  if (!raw) {
    state.appKey = null;
    if ($('#chkRememberKey').checked) lsSet(LS.appKey, null);
    lsSet(LS.boundMode, state.boundMode ? '1' : '0');
    updateKeyStatus();
    if (!silent) toast('App-Key geleert.', 'info');
    return true;
  }
  const parsed = parseHexOrBase64Key(raw);
  if (!parsed) {
    if (!silent) toast('App-Key ungültig: erwartet werden 16 Byte als Hex (32 Zeichen) oder Base64.', 'err', 4200);
    return false;
  }
  state.appKey = parsed;
  const remember = Boolean($('#chkRememberKey').checked);
  if (remember) lsSet(LS.appKey, bytesToHex(parsed));
  else lsSet(LS.appKey, null);
  lsSet(LS.boundMode, state.boundMode ? '1' : '0');
  if (state.boundMode && !remember) {
    log('info', 'Hinweis: App-Key-Modus aktiv, Schlüssel wird nicht gespeichert (nur für diese Sitzung).');
  }
  updateKeyStatus();
  if (!silent) toast('App-Key übernommen (16 Byte).', 'ok');
  return true;
}

// ---------------------------------------------------------------------------
// Verbindungsoptionen (Seriennummer / Pairing-Passwort)
// ---------------------------------------------------------------------------

function updateConnOptsStatus() {
  const el = $('#connOptsStatus');
  if (!el) return;
  const serialInput = $('#manualSerialInput');
  const serial = normalizeSerial(serialInput ? serialInput.value : '');
  const pwd = state.pairPwd || loadPairPwd();
  const parts = [];
  if (serial) {
    parts.push(
      isValidSerial(serial)
        ? `Seriennummer aktiv: ${serial} (wird vor dem GATT-Namen als Schlüssel probiert).`
        : `Seriennummer unvollständig: ${serial.length}/14 Zeichen.`
    );
  } else {
    parts.push('Keine manuelle Seriennummer – es wird der GATT-Name (0x2A00) gelesen.');
  }
  parts.push(
    pwd
      ? 'Pairing-Passwort gespeichert (wird verwendet, wenn der Roller ein gespeichertes Pairing meldet).'
      : 'Kein Pairing-Passwort gespeichert.'
  );
  el.textContent = parts.join(' ');
}

/** Übernimmt Seriennummer + Pairing-Passwort aus der UI (Validierung + Speicherung). */
function applyConnOptsFromUI({ silent = false } = {}) {
  const serialInput = $('#manualSerialInput');
  const pwdInput = $('#pairPwdInput');
  const serial = normalizeSerial(serialInput ? serialInput.value : '');
  if (serialInput && serialInput.value !== serial) serialInput.value = serial;
  if (serial && !isValidSerial(serial)) {
    if (!silent) toast('Seriennummer ungültig: nötig sind 14 Zeichen (Buchstaben/Ziffern), z. B. 1TEG2612A00123.', 'warn', 4200);
    updateConnOptsStatus();
    return false;
  }
  const rawPwd = pwdInput ? pwdInput.value.trim() : '';
  let pwd = null;
  if (rawPwd) {
    const parsed = parseHexOrBase64Key(rawPwd);
    if (!parsed || parsed.length !== 16) {
      if (!silent) toast('Pairing-Passwort ungültig: erwartet werden 16 Byte als Hex (32 Zeichen) oder Base64.', 'warn', 4200);
      updateConnOptsStatus();
      return false;
    }
    pwd = parsed;
    if (pwdInput) pwdInput.value = bytesToHex(parsed);
  }
  lsSet(LS.manualSerial, serial || null);
  state.pairPwd = pwd;
  savePairPwd(pwd);
  updateConnOptsStatus();
  if (!silent) toast('Verbindungsoptionen übernommen.', 'ok', 2000);
  return true;
}

/** Liest die aktuell eingegebenen Verbindungsoptionen (ohne zu speichern). */
function getConnOptsFromUI() {
  const serialInput = $('#manualSerialInput');
  const pwdInput = $('#pairPwdInput');
  const serialRaw = normalizeSerial(serialInput ? serialInput.value : '');
  const manualSerial = isValidSerial(serialRaw) ? serialRaw : '';
  let pairingPassword = state.pairPwd || loadPairPwd();
  const rawPwd = pwdInput ? pwdInput.value.trim() : '';
  if (rawPwd) {
    const parsed = parseHexOrBase64Key(rawPwd);
    if (parsed && parsed.length === 16) pairingPassword = parsed;
  }
  return { serialRaw, manualSerial, pairingPassword };
}

// ---------------------------------------------------------------------------
// Modellwahl
// ---------------------------------------------------------------------------

function setModel(model, { silent = false } = {}) {
  const valid = model === 'E3-PRO' ? 'E3-PRO' : 'E3';
  state.model = valid;
  for (const b of $$('.model-btn')) {
    const active = b.dataset.model === valid;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  lsSet(LS.model, valid);
  populateSnPresets();
  updateSnPreview();
  if (!silent) log('info', `Modell gewählt: ${valid === 'E3-PRO' ? 'Ninebot E3 Pro' : 'Ninebot E3'}`);
}

// ---------------------------------------------------------------------------
// Event-Bindings & Init
// ---------------------------------------------------------------------------

function bindEvents() {
  $('#btnConnect').addEventListener('click', handleConnectClick);
  $('#btnDisconnect').addEventListener('click', handleDisconnectClick);
  $('#btnRefresh').addEventListener('click', async () => {
    if (state.busy || !state.connected) return;
    log('info', 'Status wird manuell aktualisiert …');
    await refreshAll();
    toast('Status aktualisiert.', 'info', 1800);
  });

  $$('.model-btn').forEach((b) =>
    b.addEventListener('click', () => {
      if (state.busy) return;
      setModel(b.dataset.model);
    })
  );

  $('#btnUnlock').addEventListener('click', handleUnlock);
  $('#btnSport32').addEventListener('click', () => handleSport32({ force: false }));
  $('#btnSportRecheck').addEventListener('click', () => handleSport32({ force: false }));
  $('#btnSportForce').addEventListener('click', handleForceSportPrompt);

  $('#snTargetPreset').addEventListener('change', () => {
    toggleSnCustomVisibility();
    updateSnPreview();
  });
  $('#snCustomPrefix').addEventListener('input', () => {
    const el = $('#snCustomPrefix');
    const cleaned = (el.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    if (el.value !== cleaned) el.value = cleaned;
    updateSnPreview();
  });
  $('#btnSnWrite').addEventListener('click', handleSnWriteClick);
  $('#btnSnRestore').addEventListener('click', handleSnRestoreClick);

  $('#btnRawRead').addEventListener('click', handleRawRead);
  $('#btnRawReadAfter').addEventListener('click', handleRawRead);
  $('#btnRawWriteNr').addEventListener('click', () => handleRawWrite('nr'));
  $('#btnRawWriteAck').addEventListener('click', () => handleRawWrite('ack'));

  $('#btnSaveKey').addEventListener('click', () => applyAppKeyFromUI());
  $('#btnClearKey').addEventListener('click', () => {
    $('#appKeyInput').value = '';
    $('#chkBoundMode').checked = false;
    state.boundMode = false;
    applyAppKeyFromUI({ silent: true });
    toast('App-Key gelöscht.', 'info');
  });
  $('#chkBoundMode').addEventListener('change', () => {
    state.boundMode = Boolean($('#chkBoundMode').checked);
    if (state.boundMode && !state.appKey) {
      toast('Für den App-Key-Modus zuerst einen gültigen 16-Byte-Schlüssel eintragen.', 'warn', 4200);
    }
    lsSet(LS.boundMode, state.boundMode ? '1' : '0');
    updateKeyStatus();
  });

  $('#btnLogCopy').addEventListener('click', async () => {
    const text = logAsText();
    if (!text) {
      toast('Das Log ist leer.', 'info');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast('Log in die Zwischenablage kopiert.', 'ok', 2200);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        toast(ok ? 'Log kopiert.' : 'Kopieren nicht möglich – bitte Log manuell markieren.', ok ? 'ok' : 'warn');
      } catch {
        toast('Kopieren nicht möglich.', 'warn');
      }
    }
  });

  $('#btnLogDownload').addEventListener('click', () => {
    const text = logAsText();
    if (!text) {
      toast('Das Log ist leer.', 'info');
      return;
    }
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `venoratuning-log-${stamp}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast('Log-Datei erstellt.', 'ok', 2200);
  });

  $('#btnLogClear').addEventListener('click', () => {
    state.log = [];
    $('#logView').innerHTML = '';
    $('#logCount').textContent = '0';
  });

  const manualSerialInput = $('#manualSerialInput');
  if (manualSerialInput) {
    manualSerialInput.addEventListener('input', () => {
      const v = normalizeSerial(manualSerialInput.value);
      if (manualSerialInput.value !== v) manualSerialInput.value = v;
      updateConnOptsStatus();
    });
    manualSerialInput.addEventListener('change', () => {
      lsSet(LS.manualSerial, normalizeSerial(manualSerialInput.value) || null);
      updateConnOptsStatus();
    });
  }
  const pwdInput = $('#pairPwdInput');
  if (pwdInput) {
    pwdInput.addEventListener('input', () => updateConnOptsStatus());
  }
  const btnSaveConnOpts = $('#btnSaveConnOpts');
  if (btnSaveConnOpts) {
    btnSaveConnOpts.addEventListener('click', () => applyConnOptsFromUI());
  }
  const btnClearPairPwd = $('#btnClearPairPwd');
  if (btnClearPairPwd) {
    btnClearPairPwd.addEventListener('click', () => {
      state.pairPwd = null;
      if (pwdInput) pwdInput.value = '';
      savePairPwd(null);
      updateConnOptsStatus();
      toast('Pairing-Passwort gelöscht.', 'info', 1800);
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.connected && !state.busy) pollTick();
  });
}

function init() {
  // Gespeichertes Modell
  const storedModel = lsGet(LS.model);
  if (storedModel === 'E3' || storedModel === 'E3-PRO') state.model = storedModel;

  // Gespeicherten App-Key / Modus laden
  const storedKey = loadStoredAppKey();
  state.boundMode = lsGet(LS.boundMode) === '1';
  if (storedKey) {
    state.appKey = storedKey;
    $('#appKeyInput').value = bytesToHex(storedKey);
  }
  $('#chkBoundMode').checked = state.boundMode;
  updateKeyStatus();

  // Gespeicherte Verbindungsoptionen (manuelle Seriennummer / Pairing-Passwort)
  const storedSerial = normalizeSerial(lsGet(LS.manualSerial) || '');
  const serialInput = $('#manualSerialInput');
  if (serialInput && storedSerial) serialInput.value = storedSerial;
  const storedPwd = loadPairPwd();
  if (storedPwd) {
    state.pairPwd = storedPwd;
    const pwdInput = $('#pairPwdInput');
    if (pwdInput) pwdInput.value = bytesToHex(storedPwd);
  }
  updateConnOptsStatus();

  bindEvents();
  setModel(state.model, { silent: true });
  renderSnSection();
  refreshEnvironment();
  updateButtonStates();

  log('info', 'VenoraTuning bereit. Wähle deinen Roller und tippe auf „Mit Roller verbinden“.');
  if (isNativeApp()) log('info', 'Native iOS-App erkannt (CoreBluetooth, offline – kein Server, kein Bluefy nötig).');
  else if (isBluefy()) log('info', 'Bluefy-Browser erkannt.');
  if (window.isSecureContext === false && !isNativeApp()) log('error', 'Seite läuft NICHT in einem sicheren Kontext (HTTPS erforderlich).');
  else if (!getBluetooth()) log('warn', 'Web Bluetooth ist in diesem Browser nicht verfügbar.');

  // PWA-Service-Worker nur im HTTPS-Deployment registrieren (nicht lokal / im Test / in der nativen App)
  if (
    !isNativeApp() &&
    'serviceWorker' in navigator &&
    location.protocol === 'https:' &&
    !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
  ) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((e) => {
        log('warn', `Service Worker nicht registriert: ${e.message}`);
      });
    });
  }

  // Öffentliche Handle für Tests/Diagnose (Konsole) – ändert nichts am Ablauf
  window.__VENORA_APP__ = { state, log, refreshEnvironment, updateButtonStates, refreshAll };
  window.__venoraReady = true;
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
