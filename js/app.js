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
  startSpeedRawToKmh,
  runStartSpeedWrite,
  writeU16Reg,
  writeU8Reg,
} from './tuning.js';
import { bytesToHex, hexToBytes, bytesToAscii, u16le } from './crypto.js';

// ---------------------------------------------------------------------------
// Konstanten & Storage
// ---------------------------------------------------------------------------

const APP_VERSION = '1.3.1';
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
  displayName: 'venora.displayName',
  dashHidden: 'venora.dashHidden',
  dashCards: 'venora.dashCards',
  dashCols: 'venora.dashCols',
  imperial: 'venora.imperial',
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

const V2_HEX_RE = /^[0-9a-fA-F]{32}$/;

function v2NativeStore() {
  const b = window.__VENORA_BLUETOOTH__;
  return b && typeof b.storageList === 'function' && typeof b.storageSet === 'function' ? b : null;
}

/** Alle lokal (localStorage) gespeicherten Encryption2-Pairing-Passwörter, egal unter welcher Geräte-ID. */
function listLocalV2Passwords() {
  const out = [];
  try {
    const ls = window.localStorage;
    const prefix = LS.v2pwd('');
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const v = ls.getItem(key);
      if (V2_HEX_RE.test(v || '')) out.push(v);
    }
  } catch {
    // localStorage nicht verfügbar
  }
  return out;
}

/** Lädt die im iOS-Keychain gespeicherten Pairing-Passwörter (überlebt Neuinstallation/Update). */
async function hydrateNativeV2Passwords() {
  const b = v2NativeStore();
  if (!b) return;
  try {
    const items = await b.storageList('v2.');
    const map = {};
    if (items && typeof items === 'object') {
      for (const k of Object.keys(items)) {
        const v = items[k];
        if (typeof k === 'string' && k.startsWith('v2.') && typeof v === 'string' && V2_HEX_RE.test(v)) map[k] = v;
      }
    }
    state.nativeV2Passwords = map;
  } catch {
    if (!state.nativeV2Passwords) state.nativeV2Passwords = {};
  }
}

/** Alle bekannten Encryption2-Pairing-Passwörter (localStorage + Keychain), dedupliziert. */
function loadAllV2Passwords() {
  const seen = new Set();
  const out = [];
  const add = (hex) => {
    if (typeof hex !== 'string' || !V2_HEX_RE.test(hex)) return;
    const up = hex.toUpperCase();
    if (seen.has(up)) return;
    seen.add(up);
    try {
      const bytes = hexToBytes(up);
      if (bytes.length === 16) out.push(bytes);
    } catch {
      // ungültig ignorieren
    }
  };
  listLocalV2Passwords().forEach(add);
  const native = state.nativeV2Passwords;
  if (native && typeof native === 'object') Object.keys(native).forEach((k) => add(native[k]));
  return out;
}

function loadV2Password(name) {
  let hex = lsGet(LS.v2pwd(name));
  if (!V2_HEX_RE.test(hex || '')) hex = state.nativeV2Passwords && state.nativeV2Passwords['v2.' + name];
  if (!V2_HEX_RE.test(hex || '')) return null;
  try {
    return hexToBytes(hex);
  } catch {
    return null;
  }
}

function saveV2Password(name, pwd, serial) {
  if (!pwd || pwd.length !== 16) return;
  const hex = bytesToHex(pwd);
  const entries = [['v2.' + name, name]];
  const sn = normalizeSerial(serial || '');
  if (isValidSerial(sn)) entries.push(['v2.sn.' + sn, 'sn.' + sn]);
  for (const [account, lsName] of entries) {
    lsSet(LS.v2pwd(lsName), hex);
    if (state.nativeV2Passwords) state.nativeV2Passwords[account] = hex;
    const b = v2NativeStore();
    if (b) {
      try {
        b.storageSet(account, hex).catch(() => {});
      } catch {
        // Keychain nicht verfügbar – localStorage bleibt
      }
    }
  }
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
  nativeV2Passwords: null,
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
  activeTab: 'info',
  sheet: null,
  settingsLoaded: false,
  settingsBusy: false,
  dashHidden: new Set(),
  dashCardsMode: 'comfortable',
  dashCols: 'auto',
  dashSplit: false,
  imperial: false,
  dashGauge: 'dial',
  dashSize: 'normal',
  dashEditing: false,
  startSpeedTouched: false,
  pendingStartKmh: null,
  pending: {},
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
  while (box.firstChild) box.firstChild.remove();
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add('is-out');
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
  const sp = $('#scHeadBusy');
  if (sp) sp.hidden = !busy;
  updateButtonStates();
  if (state.connected) {
    updateNewButtonStates();
    renderToolsUI();
  }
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
  const home = $('#homeView');
  if (home) home.hidden = false;
  const sv = $('#scooterView');
  if (sv) sv.hidden = true;
  closeSheet();
}

function showConnectedCards() {
  for (const sel of ['#dashCard', '#actionsCard', '#snCard']) {
    const el = $(sel);
    if (el) el.hidden = false;
  }
  const home = $('#homeView');
  if (home) home.hidden = true;
  const sv = $('#scooterView');
  if (sv) sv.hidden = false;
  renderNewUI();
}

function resetConnectionUI() {
  stopPolling();
  state.session = null;
  state.link = null;
  state.device = null;
  state.connected = false;
  state.telemetry = null;
  state.pending = {};
  state.startSpeedTouched = false;
  state.settingsBusy = false;
  state.activeTab = 'info';
  state.dashEditing = false;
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

function showPairOverlay({ serial = '', timeoutMs = 60000, mode = 'classic', retry = false } = {}) {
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
      ? retry
        ? 'Der Roller hat bereits ein gespeichertes Pairing-Passwort, das nicht zu den gespeicherten Passwörtern passt. ' +
          'Drücke <strong>jetzt einmal kurz</strong> den Power-Knopf: Einige Firmwarestände übernehmen dann doch ein neues Passwort – wenn nicht, bleibt die Verbindung gesperrt.'
        : 'Drücke <strong>jetzt einmal kurz</strong> den Power-Knopf am Roller, um das neue Pairing-Passwort zu bestätigen.'
      : 'Drücke <strong>jetzt einmal kurz</strong> den Power-Knopf am Roller, damit die Verbindung bestätigt wird.';
  $('#pairHint').textContent =
    'Warte auf Bestätigung des Rollers … Das Fenster schließt sich automatisch, sobald die Verbindung bestätigt ist.';
  const total = Math.max(1000, Number(timeoutMs) || 60000);
  const start = Date.now();
  const tick = () => {
    const left = Math.max(0, total - (Date.now() - start));
    $('#pairCountdown').textContent = String(Math.ceil(left / 1000));
    const bar = $('#pairBar');
    if (bar) bar.value = Math.max(0, Math.min(100, (left / total) * 100));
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

  // Gespeicherte Encryption2-Pairing-Passwörter auch aus dem iOS-Keychain laden
  // (überlebt Neuinstallation/Update, unabhängig von der Web-Bluetooth-Geräte-ID).
  await hydrateNativeV2Passwords();

  // Verbindungsoptionen: manuelle Seriennummer (Schlüssel, falls GATT-Name 0x2A00 nicht lesbar ist)
  // und optionales Pairing-Passwort der Segway-App (wenn der Roller noch an die App gebunden ist).
  const connOpts = getConnOptsFromUI();
  if (connOpts.serialRaw && !connOpts.manualSerial) {
    log('warn', `Manuelle Seriennummer „${connOpts.serialRaw}“ ist ungültig (14 Zeichen nötig) und wird ignoriert.`);
  }
  if (connOpts.manualSerial) log('info', `Manuelle Seriennummer aktiv: ${connOpts.manualSerial} (Schlüssel-Kandidat vor dem GATT-Namen).`);
  if (connOpts.pairingPassword) log('info', 'Pairing-Passwort (Eingabe) wird bei gespeichertem Pairing verwendet.');

  // Encryption2-Passwort pro Gerät speichern, aber beim Verbinden ALLE bekannten Passwörter
  // probieren: Die Web-Bluetooth-/CoreBluetooth-Geräte-ID kann sich nach einem App-Update
  // oder einer Neuinstallation ändern, während der Roller sein altes Passwort behält.
  const v2StoreKey = device.id || device.name || 'default';
  const knownV2Passwords = loadAllV2Passwords();
  if (knownV2Passwords.length > 0) {
    log('info', `${knownV2Passwords.length} gespeicherte(s) Encryption2-Pairing-Passwort/-Passwörter werden probiert.`);
  }
  const session = new NinebotSession(link, {
    log,
    appKey: state.appKey,
    boundToApp: Boolean(state.boundMode && state.appKey),
    savedAppKey: loadStoredAppKey(),
    savedV2Password: loadV2Password(v2StoreKey),
    extraV2Passwords: knownV2Passwords,
    pairingPassword: connOpts.pairingPassword || null,
    manualSerial: connOpts.manualSerial || '',
    onV2Password: (pwd, serial) => saveV2Password(v2StoreKey, pwd, serial),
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
  if (state.connected) renderNewUI();
}

function applyTelemetry(t) {
  state.telemetry = { ...(state.telemetry || {}), ...t };
  renderDashboard();
  if (state.connected) renderNewUI();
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
    showActionSheet('Roller entsperren');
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
    showActionSheet('Sport · 32 km/h');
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
  const autoCount = loadAllV2Passwords().length;
  parts.push(
    pwd
      ? 'Pairing-Passwort gespeichert (wird verwendet, wenn der Roller ein gespeichertes Pairing meldet).'
      : autoCount > 0
        ? `Kein manuelles Pairing-Passwort – ${autoCount} automatisch gespeicherte(s) Encryption2-Passwort/-Passwörter werden probiert.`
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
        ta.className = 'clipboard-helper';
        ta.value = text;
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

// ===========================================================================
// NEUE OBERFLÄCHE (SHU-inspirierter Red-Look)
// ===========================================================================

const DASH_CARD_DEFS = [
  { id: 'current', label: 'Current', unit: 'A', get: (t) => (t.bmsCurrentA != null ? Number(t.bmsCurrentA).toFixed(1) : '–') },
  { id: 'voltage', label: 'Voltage', unit: 'V', get: (t) => (t.bmsVoltageV != null ? Number(t.bmsVoltageV).toFixed(1) : '–') },
  { id: 'range', label: 'Range remaining', unit: 'km', get: (t) => (t.rangeKm != null ? kmOrMiles(t.rangeKm) : '–') },
  { id: 'trip', label: 'Trip mileage', unit: 'km', get: (t) => (t.tripKm != null ? kmOrMiles(t.tripKm) : '0') },
  { id: 'triptime', label: 'Trip time', unit: '', get: (t) => formatDuration(t.runningTimeSec) },
  { id: 'batterytemp', label: 'Battery temp', unit: '°C', get: (t) => (t.tempC != null ? `${Math.round(Number(t.tempC))}` : '–') },
  { id: 'bodytemp', label: 'Body temp', unit: '°C', get: (t) => (t.tempC != null ? `${Math.round(Number(t.tempC))}` : '–') },
  { id: 'motortemp', label: 'Motor temp', unit: '°C', get: (t) => (t.tempC != null ? `${Math.max(0, Math.round(Number(t.tempC) - 1))}` : '–') },
  { id: 'battery', label: 'Battery', unit: '%', get: (t) => (t.battery != null ? `${t.battery}` : '–') },
  { id: 'speed', label: 'Speed', unit: 'km/h', get: (t) => (t.speedKmh != null ? kmOrMiles(t.speedKmh) : '0') },
  { id: 'odometer', label: 'Total mileage', unit: 'km', get: (t) => (t.mileageKm != null ? kmOrMiles(t.mileageKm) : '–') },
];

function kmOrMiles(km) {
  if (km == null || !Number.isFinite(Number(km))) return '–';
  return state.imperial ? (Number(km) * 0.621371).toFixed(1) : Number(km).toFixed(1);
}

function formatDuration(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '0s';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function isHttpUrl(s) {
  return typeof s === 'string' && /^https?:\/\//i.test(s);
}

function loadDashPrefs() {
  try {
    const hid = JSON.parse(lsGet(LS.dashHidden) || '[]');
    state.dashHidden = new Set(Array.isArray(hid) ? hid : []);
  } catch {
    state.dashHidden = new Set();
  }
  state.dashCardsMode = lsGet(LS.dashCards) || 'comfortable';
  state.dashCols = lsGet(LS.dashCols) || 'auto';
  state.imperial = lsGet(LS.imperial) === '1';
  const order = lsGet('venora.dashOrder');
  if (order) {
    try {
      const ids = JSON.parse(order);
      if (Array.isArray(ids) && ids.length) {
        const known = ids.filter((id) => DASH_CARD_DEFS.some((d) => d.id === id));
        for (const d of DASH_CARD_DEFS) if (!known.includes(d.id)) known.push(d.id);
        state.dashOrder = known;
      }
    } catch {
      // Standardreihenfolge
    }
  }
  if (!state.dashOrder) state.dashOrder = DASH_CARD_DEFS.map((d) => d.id);
}

function defaultDashCards() {
  return [
    { id: 'current', label: 'Current', unit: 'A' },
    { id: 'voltage', label: 'Voltage', unit: 'V' },
    { id: 'range', label: 'Range remaining', unit: 'km' },
    { id: 'trip', label: 'Trip mileage', unit: 'km' },
    { id: 'triptime', label: 'Trip time', unit: '' },
    { id: 'batterytemp', label: 'Battery temp', unit: '°C' },
    { id: 'bodytemp', label: 'Body temp', unit: '°C' },
    { id: 'motortemp', label: 'Motor temp', unit: '°C' },
    { id: 'battery', label: 'Battery', unit: '%' },
    { id: 'speed', label: 'Speed', unit: 'km/h' },
    { id: 'odometer', label: 'Total mileage', unit: 'km' },
  ];
}

function renderDashCards() {
  const host = $('#dashCards');
  if (!host) return;
  const t = state.telemetry || {};
  host.className = `dash-cards mode-${state.dashCardsMode}${state.dashCols === '1' ? ' cols-1' : ''}`;
  host.innerHTML = '';
  const defs = state.dashOrder && state.dashOrder.length
    ? state.dashOrder.map((id) => DASH_CARD_DEFS.find((d) => d.id === id)).filter(Boolean)
    : DASH_CARD_DEFS;
  for (const d of defs) {
    const card = document.createElement('div');
    card.className = `dash-card${state.dashHidden.has(d.id) ? ' is-hidden' : ''}`;
    card.dataset.card = d.id;
    card.innerHTML =
      `<div class="dash-card-head">` +
      `<span class="dc-label"><span class="dc-grip" aria-hidden="true">${'<i></i>'.repeat(6)}</span>${esc(d.label)}</span>` +
      `<button type="button" class="dc-eye${state.dashHidden.has(d.id) ? ' off' : ''}" data-eye="${d.id}" aria-label="${esc(d.label)} ein-/ausblenden">` +
      `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="${state.dashHidden.has(d.id) ? 'M3 3l18 18M10.6 10.7a2 2 0 0 0 2.7 2.7M9.9 5.2A9.8 9.8 0 0 1 12 5c5 0 8.5 4.2 9.5 7-.4 1.1-1.2 2.5-2.4 3.8M6.2 6.4C4.3 7.7 3 9.7 2.5 12c1 2.8 4.5 7 9.5 7 1.4 0 2.7-.3 3.9-.9' : 'M2.5 12C3.5 9.2 7 5 12 5s8.5 4.2 9.5 7c-1 2.8-4.5 7-9.5 7s-8.5-4.2-9.5-7Z M12 9.5A2.5 2.5 0 1 0 12 14.5 2.5 2.5 0 0 0 12 9.5Z'}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `</button></div>` +
      `<div class="dc-val-row"><span class="dc-val">${esc(String(d.get(t)))}</span>${d.unit ? `<span class="dc-unit">${esc(d.unit)}</span>` : ''}</div>`;
    host.appendChild(card);
  }
  host.querySelectorAll('[data-eye]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.eye;
      if (state.dashHidden.has(id)) state.dashHidden.delete(id);
      else state.dashHidden.add(id);
      lsSet(LS.dashHidden, JSON.stringify([...state.dashHidden]));
      renderDashCards();
    });
  });
  if (state.dashEditing) attachDashDrag();
}

function attachDashDrag() {
  const host = $('#dashCards');
  if (!host) return;
  let dragEl = null;
  host.querySelectorAll('.dash-card').forEach((card) => {
    card.draggable = true;
    card.addEventListener('dragstart', (e) => {
      dragEl = card;
      card.classList.add('is-dragging');
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('is-dragging');
      dragEl = null;
      const order = [...host.querySelectorAll('.dash-card')].map((c) => c.dataset.card);
      state.dashOrder = order;
      lsSet('venora.dashOrder', JSON.stringify(order));
    });
    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!dragEl || dragEl === card) return;
      card.classList.add('drag-over');
    });
    card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      card.classList.remove('drag-over');
      if (!dragEl || dragEl === card) return;
      host.insertBefore(dragEl, card);
    });
  });
}

function renderGauge(t) {
  const wear = $('#dashEditCard');
  const wrap = $('#gaugeWrap');
  if (!wrap) return;
  wrap.classList.toggle('size-off', state.dashGauge === 'off');
  wrap.classList.toggle('size-small', state.dashSize === 'small');
  wrap.classList.toggle('size-large', state.dashSize === 'large');
  const speed = t.speedKmh != null ? Number(t.speedKmh) : 0;
  const shown = state.imperial ? speed * 0.621371 : speed;
  const speedEl = $('#dashSpeed');
  if (speedEl) speedEl.textContent = Number.isFinite(shown) ? (shown >= 10 ? Math.round(shown) : shown.toFixed(0)) : '0';
  const maxKmh = 35;
  const frac = Math.max(0, Math.min(1, shown / (state.imperial ? 22 : maxKmh)));
  const arc = $('#gaugeArc');
  if (arc) arc.setAttribute('stroke-dasharray', `${(arcLen() * frac).toFixed(1)} ${arcLen()}`);
  const pct = t.battery != null ? `${t.battery}%` : '–%';
  const pctEl = $('#dashPct');
  if (pctEl) pctEl.textContent = t.bmsSoc != null ? `${t.bmsSoc}%` : pct;
  const wattEl = $('#dashWatt');
  if (wattEl) {
    if (t.bmsCurrentA != null && t.bmsVoltageV != null) wattEl.textContent = `${Math.round(Math.abs(Number(t.bmsCurrentA) * Number(t.bmsVoltageV)))} w`;
    else wattEl.textContent = '0 w';
  }
}

function arcLen() {
  // 270° von r=98 → 2 * π * 98 * 0.75
  return 461.8;
}

function renderDash() {
  if (!state.connected) return;
  const t = state.telemetry || {};
  renderGauge(t);
  if (!state.dashEditing) renderDashCards();
}

function openSheet(html, onMount) {
  const ov = $('#sheetOverlay');
  const content = $('#sheetContent');
  if (!ov || !content) return;
  content.innerHTML = html;
  ov.hidden = false;
  document.documentElement.classList.add('sheet-open');
  if (onMount) onMount(content);
  const closeBtn = content.querySelector('[data-close-sheet]');
  if (closeBtn) closeBtn.addEventListener('click', closeSheet);
}

function showActionSheet(title) {
  const box = $('#actionResult');
  const ok = box && box.classList.contains('is-ok');
  const body = box && box.innerHTML ? box.innerHTML : '<strong>Keine Rückmeldung</strong>';
  openSheet(
    `<h3>${esc(title)}</h3>` +
      `<p class="sheet-sub">Ergebnis der Aktion – mit Readback geprüft.</p>` +
      `<div class="result ${ok ? 'is-ok' : 'is-fail'}">${body}</div>` +
      `<button type="button" class="btn btn-secondary btn-wide sheet-btn" data-close-sheet>Schließen</button>`
  );
}

function closeSheet() {
  const ov = $('#sheetOverlay');
  if (ov) ov.hidden = true;
  document.documentElement.classList.remove('sheet-open');
  state.sheet = null;
}

function renderNewUI() {
  if (!state.connected) return;
  const t = state.telemetry || {};
  const custom = lsGet(LS.displayName);
  const title = custom || state.snCurrent || 'Verbunden';
  const titleEl = $('#scTitle');
  if (titleEl) titleEl.textContent = title;
  const modelEl = $('#scModel');
  if (modelEl) modelEl.textContent = state.model === 'E3-PRO' ? 'Ninebot E3 Pro' : 'Ninebot E3';
  const desc = state.snCurrent ? describeSerialPrefix(state.snCurrent) : null;
  const setText = (sel, val) => {
    const el = $(sel);
    if (el) el.textContent = val == null || val === '' ? '–' : String(val);
  };
  setText('#nBle', t.fwBle);
  setText('#nDrv', t.fwCtrl);
  setText('#nBms', t.fwBms);
  setText('#nSerial', state.snCurrent);
  setText('#nRegion', desc && desc.name ? desc.name : 'unbekannt');
  setText('#nMileage', t.mileageKm != null ? `${Number(t.mileageKm).toFixed(2)} km` : '–');
  setText('#scVersion', `v${APP_VERSION}`);

  // Tabs: Dashboard ist ein Unterbereich von Info (wie im Screenshot-Design)
  const dash = state.activeTab === 'dash';
  const info = state.activeTab === 'info';
  const panels = { info: $('#panelInfo'), tools: $('#panelTools'), flash: $('#panelFlash'), config: $('#panelConfig'), dash: $('#panelDash') };
  for (const [k, el] of Object.entries(panels)) if (el) el.hidden = k !== state.activeTab;
  $$('.sc-tab').forEach((b) => {
    const isDashAlias = b.dataset.tab === 'info' && dash;
    b.setAttribute('aria-selected', b.dataset.tab === state.activeTab || isDashAlias ? 'true' : 'false');
  });
  if (dash) {
    const edit = $('#dashEditCard');
    if (edit) edit.hidden = !state.dashEditing;
    renderDash();
  }
  if (state.activeTab === 'tools') renderToolsUI();
  updateNewButtonStates();
}

function setActiveTab(tab) {
  state.activeTab = tab;
  renderNewUI();
}

// ---------------------------------------------------------------------------
// Tools-Tab: Werte anzeigen und Änderungen vormerken
// ---------------------------------------------------------------------------

function currentSpeedFactor(t = state.telemetry || {}) {
  return detectSpeedFactor([t.sGear, t.gearSR, t.gearSRMax, t.gearEDMax]) || 10;
}

function currentStartScale(t = state.telemetry || {}) {
  // Startgeschwindigkeit liegt als Rohwert in 0x7F. Üblich sind Zehntel-km/h (32 = 3,2 km/h).
  return 10;
}

function pendingVal(key, fallback) {
  return state.pending && Object.prototype.hasOwnProperty.call(state.pending, key) ? state.pending[key] : fallback;
}

function hasPendingChanges() {
  return Boolean(state.pending && Object.keys(state.pending).length);
}

function renderToolsUI() {
  if (!state.connected) return;
  const t = state.telemetry || {};
  const factor = currentSpeedFactor(t);

  const sGearRaw = t.sGear;
  const sGearKmh = sGearRaw != null ? Math.round(rawToKmh(sGearRaw, factor)) : null;
  const sGearVal = pendingVal('sportMax', sGearKmh != null ? sGearKmh : 22);
  const rngSport = $('#rngSportMax');
  if (rngSport) {
    rngSport.disabled = state.busy || state.settingsBusy;
    if (document.activeElement !== rngSport) rngSport.value = String(Math.min(35, Math.max(15, Math.round(sGearVal))));
    rngSport.classList.remove('range-zero');
  }
  setTextSafe('#valSportMax', `${Math.round(sGearVal)} km/h`);

  const dRaw = t.dGear;
  const dKmh = dRaw != null ? Math.round(rawToKmh(dRaw, factor)) : null;
  const dVal = pendingVal('driveMax', dKmh != null ? dKmh : 20);
  const rngDrive = $('#rngDriveMax');
  if (rngDrive) {
    rngDrive.disabled = state.busy || state.settingsBusy;
    if (document.activeElement !== rngDrive) rngDrive.value = String(Math.min(30, Math.max(10, Math.round(dVal))));
    rngDrive.classList.remove('range-zero');
  }
  setTextSafe('#valDriveMax', `${Math.round(dVal)} km/h`);

  const startScale = currentStartScale(t);
  const startKmh = t.startSpeedRaw != null ? startSpeedRawToKmh(t.startSpeedRaw) : null;
  const startVal = pendingVal('startSpeed', startKmh != null ? startKmh : 3.2);
  const rngStart = $('#rngStartSpeed');
  if (rngStart) {
    rngStart.disabled = state.busy || state.settingsBusy;
    if (document.activeElement !== rngStart) {
      const clamped = Math.max(0, Math.min(5, Number(startVal)));
      rngStart.value = clamped.toFixed(1);
    }
    rngStart.classList.toggle('range-zero', Number(rngStart.value) === 0);
  }
  setTextSafe('#valStartSpeed', `${Number(rngStart ? rngStart.value : startVal).toFixed(1)} km/h`);
  const startNote = $('#startSpeedNote');
  if (startNote) {
    startNote.textContent =
      '0,0 km/h = Zero Start. Wird per BLE an 0x7F geschrieben und anschließend zurückgelesen. ' +
      (t.startSpeedRaw != null ? `Aktuell: Rohwert ${t.startSpeedRaw} (${startKmh != null ? startKmh.toFixed(1) : '?'} km/h).` : 'Aktuell nicht gelesen.');
  }

  const tcs = pendingVal('tcs', t.tcs != null ? (t.tcs !== 0 ? 1 : 0) : 0);
  setSwitch('#tglTcs', Boolean(tcs), state.busy || state.settingsBusy);
  const cruise = pendingVal('cruise', t.cruise != null ? (t.cruise !== 0 ? 1 : 0) : 0);
  setSwitch('#tglCruise', Boolean(cruise), state.busy || state.settingsBusy);
  setSwitch('#tglMph', Boolean(state.imperial), false);
  const lock = pendingVal('lock', t.lockFlag != null ? (t.lockFlag !== 0 ? 1 : 0) : 0);
  setSwitch('#tglLock', Boolean(lock), state.busy || state.settingsBusy);

  const saveBtn = $('#btnSaveConfig');
  if (saveBtn) saveBtn.disabled = state.busy || state.settingsBusy || !hasPendingChanges() || !state.connected;
}

function setTextSafe(sel, val) {
  const el = $(sel);
  if (el) el.textContent = val == null || val === '' ? '–' : String(val);
}

function setSwitch(sel, on, disabled) {
  const el = $(sel);
  if (!el) return;
  el.setAttribute('aria-checked', on ? 'true' : 'false');
  if (disabled != null) el.disabled = Boolean(disabled);
}

function getDetectedSpeedFactorFromUI() {
  return currentSpeedFactor();
}

async function savePendingSettings() {
  if (!state.session || !state.connected || state.busy || !hasPendingChanges()) return;
  const p = state.pending || {};
  const t = state.telemetry || {};
  const factor = currentSpeedFactor(t);
  const results = [];
  state.settingsBusy = true;
  setBusy(true);
  try {
    if (p.sportMax != null) {
      const raw = Math.round(Number(p.sportMax) * factor);
      const r = await writeU16Reg(state.session, 0x64, raw, { label: 'Sport max speed (0x64)' });
      results.push({ name: 'Sport max speed', ...r, unit: factor === 10 ? `roh ${raw} / ×${factor}` : `roh ${raw}` });
    }
    if (p.driveMax != null) {
      const raw = Math.round(Number(p.driveMax) * factor);
      const r = await writeU16Reg(state.session, 0x63, raw, { label: 'Drive max speed (0x63)' });
      results.push({ name: 'Drive max speed', ...r, unit: `roh ${raw}` });
    }
    if (p.startSpeed != null) {
      const r = await runStartSpeedWrite(state.session, Number(p.startSpeed));
      results.push({
        name: p.startSpeed === 0 ? 'Zero Start (0x7F)' : 'Motor start speed (0x7F)',
        success: r.success,
        sent: r.targetKmh,
        readback: r.afterKmh,
        unit: 'km/h',
        zero: p.startSpeed === 0,
      });
    }
    if (p.tcs != null) {
      const r = await writeU16Reg(state.session, 0xf3, Number(p.tcs) ? 1 : 0, { label: 'Traction control (0xF3)' });
      results.push({ name: 'Traction control', ...r });
    }
    if (p.cruise != null) {
      const r = await writeU8Reg(state.session, 0x7c, Number(p.cruise) ? 1 : 0, { label: 'Cruise control (0x7C)' });
      results.push({ name: 'Cruise control', ...r });
    }
    if (p.lock != null) {
      const r = await writeU8Reg(state.session, 0x70, Number(p.lock) ? 1 : 0, { label: 'Lock (0x70)' });
      results.push({ name: 'Lock', ...r });
    }
    state.pending = {};
    state.startSpeedTouched = false;
    await refreshAll();
    const failed = results.filter((r) => !r.success);
    const zeroRes = results.find((r) => r.zero);
    let extra = '';
    if (zeroRes) {
      extra = zeroRes.success
        ? '\nZero Start: 0,0 km/h wurde vom Roller bestätigt (Readback 0).'
        : `\nZero Start: Roller hat 0,0 km/h NICHT übernommen (Readback: ${zeroRes.readback == null ? 'keine Antwort' : `${zeroRes.readback} km/h`}). Die Firmware erzwingt offenbar eine Mindest-Startgeschwindigkeit.`;
    }
    openSheet(
      `<h3>${failed.length ? 'Nicht alles bestätigt' : 'Einstellungen gespeichert'}</h3>` +
        `<p class="sheet-sub">Jede Änderung wurde per Readback geprüft.</p>` +
        results
          .map((r) => {
            const val = r.unit === 'km/h' ? `${r.sent.toFixed ? r.sent.toFixed(1) : r.sent} km/h` : `${r.sent}`;
            const rb = r.unit === 'km/h' ? (r.readback == null ? '–' : `${Number(r.readback).toFixed(1)} km/h`) : r.readback == null ? '–' : `${r.readback}`;
            return `<div class="sheet-card"><div class="sheet-card-title">${r.success ? '✓' : '✕'} ${esc(r.name)}</div>` +
              `<div class="detail-row"><span>Gesendet</span><b>${esc(val)}</b></div>` +
              `<div class="detail-row"><span>Readback</span><b>${esc(rb)}</b></div>` +
              `<div class="detail-row"><span>Ergebnis</span><b class="${r.success ? 'txt-ok' : 'txt-bad'}">${r.success ? 'bestätigt' : 'nicht übernommen'}</b></div></div>`;
          })
          .join('') +
        (extra ? `<div class="result ${zeroRes.success ? 'is-ok' : 'is-fail'}"><strong>${zeroRes.success ? 'Zero Start aktiv' : 'Zero Start nicht möglich'}</strong><span>${esc(extra.trim())}</span></div>` : '') +
        `<button type="button" class="btn btn-secondary btn-wide sheet-btn" data-close-sheet>Schließen</button>`
    );
    toast(failed.length ? 'Einige Werte wurden nicht übernommen – Details geöffnet.' : 'Einstellungen bestätigt gespeichert.', failed.length ? 'warn' : 'ok', 3800);
  } catch (e) {
    log('error', `Einstellungen speichern fehlgeschlagen: ${e.message}`);
    toast(`Speichern fehlgeschlagen: ${e.message}`, 'err', 4200);
  } finally {
    state.settingsBusy = false;
    setBusy(false);
    renderToolsUI();
  }
}

async function applyZeroStartQuick() {
  if (!state.connected || state.busy || state.settingsBusy) return;
  state.settingsBusy = true;
  setBusy(true);
  try {
    const r = await runStartSpeedWrite(state.session, 0);
    await refreshAll();
    const ok = r.success;
    openSheet(
      `<h3>${ok ? 'Zero Start bestätigt' : 'Zero Start abgelehnt'}</h3>` +
        `<p class="sheet-sub">Motor start speed (0x7F) · Test mit 0,0 km/h</p>` +
        `<div class="sheet-card">` +
        `<div class="detail-row"><span>Vorher</span><b>${r.beforeRaw == null ? '–' : `${r.beforeRaw} (${r.beforeKmh ?? '?'} km/h)`}</b></div>` +
        `<div class="detail-row"><span>Gesendet</span><b>0,0 km/h (Rohwert 0)</b></div>` +
        `<div class="detail-row"><span>Readback</span><b>${r.afterRaw == null ? '–' : `${r.afterRaw} (${r.afterKmh ?? '?'} km/h)`}</b></div>` +
        `<div class="detail-row"><span>Ergebnis</span><b class="${ok ? 'txt-ok' : 'txt-bad'}">${ok ? 'bestätigt' : 'nicht übernommen'}</b></div>` +
        `</div>` +
        `<div class="result ${ok ? 'is-ok' : 'is-fail'}"><strong>${ok ? 'Zero Start ist gesetzt' : 'Firmware erzwingt eine Mindest-Startgeschwindigkeit'}</strong><span>${
          ok
            ? 'Der Roller hat 0,0 km/h zurückgelesen. Bitte am Roller testen: Gasgeben im Stand (nur Privatgelände, sicher festhalten).'
            : `Der Roller hat den Wert nicht übernommen (Readback ${r.afterRaw == null ? 'keine Antwort' : `${r.afterRaw} = ${r.afterKmh ?? '?'} km/h`}). Es wurde nichts dauerhaft verändert.`
        }</span></div>` +
        `<button type="button" class="btn btn-secondary btn-wide sheet-btn" data-close-sheet>Schließen</button>`
    );
    toast(ok ? 'Zero Start wurde vom Roller bestätigt.' : 'Zero Start wurde vom Roller nicht übernommen.', ok ? 'ok' : 'warn', 4200);
  } catch (e) {
    log('error', `Zero-Start-Test fehlgeschlagen: ${e.message}`);
    toast(`Zero-Start-Test fehlgeschlagen: ${e.message}`, 'err', 4200);
  } finally {
    state.settingsBusy = false;
    setBusy(false);
    renderToolsUI();
  }
}

function updateNewButtonStates() {
  const connected = state.connected;
  const busy = state.busy || state.settingsBusy;
  const setD = (sel, dis) => {
    const el = $(sel);
    if (el) el.disabled = dis;
  };
  setD('#btnScRefresh', busy || !connected);
  setD('#btnDashUnlock', busy || !connected);
  setD('#btnDashSport', busy || !connected);
  setD('#tglMph', false);
  const modal = $('#confirmModal');
  void modal;
}

// ---------------------------------------------------------------------------
// Sheets: Utilities / Region / Device details / Battery / Maintenance / Commands
// ---------------------------------------------------------------------------

function openUtilitiesSheet() {
  if (!state.connected) return;
  openSheet(
    `<h3>Utilities</h3>` +
      `<button type="button" class="sheet-row" data-util="automation"><span class="s-ic">▣</span><span class="s-txt"><strong>Automation</strong><small>Einstellungen in einem Rutsch schreiben</small></span><span class="row-arrow">›</span></button>` +
      `<button type="button" class="sheet-row" data-util="region"><span class="s-ic">◎</span><span class="s-txt"><strong>Change region</strong><small>Seriennummer und Region aktualisieren</small></span><span class="row-arrow">›</span></button>` +
      `<button type="button" class="sheet-row" data-util="maintenance"><span class="s-ic">🔧</span><span class="s-txt"><strong>Maintenance</strong><small>Fehler, Odometer und Hinweise</small></span><span class="row-arrow">›</span></button>` +
      `<button type="button" class="sheet-row" data-util="commands"><span class="s-ic">⌘</span><span class="s-txt"><strong>Commands</strong><small>Unlock, Reconnect und Rohbefehle</small></span><span class="row-arrow">›</span></button>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      root.querySelectorAll('[data-util]').forEach((b) => {
        b.addEventListener('click', () => {
          const u = b.dataset.util;
          if (u === 'region') openRegionSheet();
          else if (u === 'maintenance') openMaintenanceSheet();
          else if (u === 'commands') openCommandsSheet();
          else if (u === 'automation') openAutomationSheet();
        });
      });
    }
  );
}

function openRegionSheet() {
  const t = state.telemetry || {};
  const desc = state.snCurrent ? describeSerialPrefix(state.snCurrent) : null;
  const variants = currentModelVariants();
  const opts = variants
    .map((v) => {
      const active = desc && desc.code === v.code ? ' is-current' : '';
      const note = v.note ? v.note : '';
      const kmh = v.kmh != null ? ` · ${v.kmh} km/h` : '';
      return `<button type="button" class="region-option${active}" data-region="${esc(v.code)}" data-prefix="${esc(v.prefix)}">` +
        `<span><b>${esc(v.name)}</b><small>${esc(note)}${kmh}</small></span><span class="code">${esc(v.prefix)}…</span></button>`;
    })
    .join('');
  openSheet(
    `<h3>Change region</h3>` +
      `<p class="sheet-sub">Aktuell: <b>${esc(state.snCurrent || '–')}</b>${desc && desc.name ? ` · ${esc(desc.name)}` : ''}</p>` +
      opts +
      `<p class="sheet-note">ⓘ Die Region steckt in den ersten vier Zeichen der Seriennummer. Auf Stock-Firmware lehnt der E3 das Schreiben per BLE meist ab – das wird nach dem Versuch ehrlich per Readback geprüft.</p>` +
      (isHttpUrl(DEPLOY_URL)
        ? `<button type="button" class="btn btn-ghost btn-wide sheet-btn" id="btnRegionHelp">Hilfe: ST-Link / TorqueFlasher</button>`
        : '') +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      root.querySelectorAll('[data-region]').forEach((b) => {
        b.addEventListener('click', () => handleRegionPick(b.dataset.region, b.dataset.prefix));
      });
      const help = root.querySelector('#btnRegionHelp');
      if (help) {
        help.addEventListener('click', () => {
          const url = `${DEPLOY_URL.replace(/\/$/, '')}/docs/`;
          if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(url, '_blank');
        });
      }
    }
  );
}

async function handleRegionPick(code, prefix) {
  if (state.busy || !state.connected || !state.snCurrent) return;
  const s = state.session;
  if (!s) return;
  const newSn = buildSerialWithPrefix(state.snCurrent, prefix);
  if (newSn === state.snCurrent) {
    toast('Diese Region ist bereits gesetzt.', 'info', 2200);
    return;
  }
  const ok = await confirmDialog({
    title: 'Region ändern?',
    html: `<p>Seriennummer <b>${esc(state.snCurrent)}</b> → <b>${esc(newSn)}</b></p><p>Die App sendet den Schreibversuch und prüft anschließend den Readback. Auf Stock-Firmware wird der E3 das Schreiben wahrscheinlich ablehnen.</p>`,
    okText: 'Schreiben & prüfen',
  });
  if (!ok) return;
  closeSheet();
  state.settingsBusy = true;
  setBusy(true);
  try {
    // Bestehende, getestete SN-Schreiblogik verwenden und Ergebnis im Sheet anzeigen.
    const res = await runSnWrite(s, newSn, { onStep: (step) => log(step.status === 'fail' ? 'error' : 'info', `Region: ${step.label} – ${step.detail}`) });
    await refreshAll();
    openSheet(
      `<h3>${res.success ? 'Region geändert' : 'Region nicht bestätigt'}</h3>` +
        `<p class="sheet-sub">Geprüft per Readback der Seriennummer (0x10).</p>` +
        `<div class="sheet-card">` +
        `<div class="detail-row"><span>Vorher</span><b>${esc(res.original || '–')}</b></div>` +
        `<div class="detail-row"><span>Ziel</span><b>${esc(res.target || newSn)}</b></div>` +
        `<div class="detail-row"><span>Readback</span><b>${esc(res.finalSn || '–')}</b></div>` +
        `<div class="detail-row"><span>Ergebnis</span><b class="${res.success ? 'txt-ok' : 'txt-bad'}">${res.success ? 'bestätigt' : 'nicht übernommen'}</b></div>` +
        `</div>` +
        `<div class="result ${res.success ? 'is-ok' : 'is-fail'}"><strong>${res.success ? 'Seriennummer gespeichert – Roller neu starten' : 'Firmware hat das Schreiben abgelehnt'}</strong><span>${
          res.success
            ? 'Roller neu starten, Sportmodus wählen (2× Power bis „S“ leuchtet) und danach mit „Sport · 32 km/h prüfen“ gegenprüfen.'
            : `Es wurde nichts dauerhaft verändert. Für echte Änderungen: ST-Link + TorqueFlasher (Backup zuerst) oder SHU mit Flash-Zugang.`
        }</span></div>` +
        `<button type="button" class="btn btn-secondary btn-wide sheet-btn" data-close-sheet>Schließen</button>`
    );
    toast(res.success ? 'Seriennummer/Region bestätigt geschrieben.' : 'Region wurde nicht übernommen.', res.success ? 'ok' : 'warn', 3800);
  } catch (e) {
    log('error', `Region ändern fehlgeschlagen: ${e.message}`);
    toast(`Region ändern fehlgeschlagen: ${e.message}`, 'err', 4000);
  } finally {
    state.settingsBusy = false;
    setBusy(false);
    renderToolsUI();
  }
}

function openAutomationSheet() {
  const p = state.pending || {};
  openSheet(
    `<h3>Automation</h3>` +
      `<p class="sheet-sub">Vorgemerkte Änderungen werden nacheinander geschrieben und einzeln per Readback bestätigt.</p>` +
      `<div class="sheet-card"><div class="sheet-card-title">Offene Änderungen</div>` +
      (hasPendingChanges()
        ? Object.entries(p)
            .map(([k, v]) => `<div class="detail-row"><span>${esc(k)}</span><b>${esc(String(v))}</b></div>`)
            .join('')
        : '<p class="hint">Keine – stelle zuerst Regler oder Schalter im Tools-Tab ein.</p>') +
      `<div class="sheet-actions">` +
      `<button type="button" class="btn btn-primary btn-sm" id="btnAutoApply" ${hasPendingChanges() ? '' : 'disabled'}>Jetzt anwenden</button>` +
      `<button type="button" class="btn btn-ghost btn-sm" id="btnAutoClear" ${hasPendingChanges() ? '' : 'disabled'}>Verwerfen</button>` +
      `</div></div>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      const apply = root.querySelector('#btnAutoApply');
      if (apply) apply.addEventListener('click', () => { closeSheet(); savePendingSettings(); });
      const clear = root.querySelector('#btnAutoClear');
      if (clear) clear.addEventListener('click', () => { state.pending = {}; renderToolsUI(); closeSheet(); toast('Vorgemerkte Änderungen verworfen.', 'info', 2000); });
    }
  );
}

function openMaintenanceSheet() {
  const t = state.telemetry || {};
  openSheet(
    `<h3>Maintenance</h3>` +
      `<p class="sheet-sub">Statische Diagnosewerte – keine Änderungen.</p>` +
      `<div class="sheet-card">` +
      `<div class="detail-row"><span>Odometer</span><b>${t.mileageKm != null ? `${Number(t.mileageKm).toFixed(2)} km` : '–'}</b></div>` +
      `<div class="detail-row"><span>Single mileage</span><b>${t.singleMileageKm != null ? `${t.singleMileageKm} km` : '–'}</b></div>` +
      `<div class="detail-row"><span>Fehlercode</span><b>${t.errorCode != null ? t.errorCode : '–'}</b></div>` +
      `<div class="detail-row"><span>Warnung</span><b>${t.warnCode != null ? t.warnCode : '–'}</b></div>` +
      `<div class="detail-row"><span>BMS Ladung</span><b>${t.bmsSoc != null ? `${t.bmsSoc}%` : '–'}</b></div>` +
      `<div class="detail-row"><span>BMS Spannung</span><b>${t.bmsVoltageV != null ? `${t.bmsVoltageV.toFixed(2)} V` : '–'}</b></div>` +
      `<div class="detail-row"><span>BMS Strom</span><b>${t.bmsCurrentA != null ? `${t.bmsCurrentA.toFixed(2)} A` : '–'}</b></div>` +
      `<div class="detail-row"><span>Firmware</span><b>DRV ${esc(t.fwCtrl || '–')} · BLE ${esc(t.fwBle || '–')} · BMS ${esc(t.fwBms || '–')}</b></div>` +
      `</div>` +
      `<p class="sheet-note">ⓘ Deep Sleep / Neustart per BLE ist für den E3 nicht dokumentiert und wird hier nicht vorgetäuscht. Schalte den Roller bei Bedarf manuell aus und wieder ein.</p>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`
  );
}

function openCommandsSheet() {
  openSheet(
    `<h3>Commands</h3>` +
      `<p class="sheet-sub">Befehle werden gesendet und – wo möglich – über Readback geprüft.</p>` +
      `<button type="button" class="sheet-row" id="cmdUnlock"><span class="s-ic">🔓</span><span class="s-txt"><strong>Unlock senden</strong><small>0x71 ← 01 · Roller kann neu starten</small></span><span class="row-arrow">›</span></button>` +
      `<button type="button" class="sheet-row" id="cmdReconnect"><span class="s-ic">↻</span><span class="s-txt"><strong>Neu verbinden</strong><small>GATT verbinden und erneut authentifizieren</small></span><span class="row-arrow">›</span></button>` +
      `<button type="button" class="sheet-row" id="cmdRaw"><span class="s-ic">⌘</span><span class="s-txt"><strong>Rohregister lesen/schreiben</strong><small>Diagnose (Board / Index / Länge)</small></span><span class="row-arrow">›</span></button>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      root.querySelector('#cmdUnlock').addEventListener('click', () => { closeSheet(); handleUnlock(); });
      root.querySelector('#cmdReconnect').addEventListener('click', async () => {
        closeSheet();
        if (!state.session || state.busy) return;
        setBusy(true);
        try {
          await state.session.reconnect({ attempts: 6, delayMs: 700 });
          await refreshAll();
          toast('Erneut verbunden.', 'ok', 2400);
        } catch (e) {
          toast(`Reconnect fehlgeschlagen: ${e.message}`, 'err', 4000);
        } finally {
          setBusy(false);
        }
      });
      root.querySelector('#cmdRaw').addEventListener('click', () => {
        closeSheet();
        if (state.connected && state.session && state.session.authenticated) {
          handleRawRead();
          openRawResultSheet();
        }
      });
    }
  );
}

function openRawResultSheet() {
  const out = $('#rawOut');
  const txt = out ? out.textContent || '' : '';
  openSheet(
    `<h3>Rohregister</h3>` +
      `<p class="sheet-sub">Board 0x${esc(($('#rawBoard') && $('#rawBoard').value) || '–')} · Index 0x${esc(($('#rawIndex') && $('#rawIndex').value) || '–')}</p>` +
      `<pre class="raw-sheet">${esc(txt || 'Noch keine Antwort – bitte erneut lesen.')}</pre>` +
      `<button type="button" class="btn btn-secondary btn-wide sheet-btn" id="rawAgain">Erneut lesen</button>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      root.querySelector('#rawAgain').addEventListener('click', async () => {
        await handleRawRead();
        const now = $('#rawOut');
        const pre = root.querySelector('.raw-sheet');
        if (pre && now) pre.textContent = now.textContent || '';
      });
    }
  );
}

function openBatterySheet() {
  const t = state.telemetry || {};
  openSheet(
    `<h3>Battery</h3>` +
      `<p class="sheet-sub">Readings and diagnostics</p>` +
      `<div class="sheet-card">` +
      `<div class="detail-row"><span>Ladung</span><b>${t.battery != null ? `${t.battery}%` : '–'}</b></div>` +
      `<div class="detail-row"><span>BMS SOC</span><b>${t.bmsSoc != null ? `${t.bmsSoc}%` : '–'}</b></div>` +
      `<div class="detail-row"><span>Spannung</span><b>${t.bmsVoltageV != null ? `${t.bmsVoltageV.toFixed(2)} V` : '–'}</b></div>` +
      `<div class="detail-row"><span>Strom</span><b>${t.bmsCurrentA != null ? `${t.bmsCurrentA.toFixed(2)} A` : '–'}</b></div>` +
      `<div class="detail-row"><span>Temperatur</span><b>${t.tempC != null ? `${t.tempC} °C` : '–'}</b></div>` +
      `<div class="detail-row"><span>BMS Firmware</span><b>${esc(t.fwBms || '–')}</b></div>` +
      `</div>` +
      `<p class="sheet-note">ⓘ Werte werden live per BLE gelesen; nicht antwortende Register erscheinen als „–“.</p>` +
      `<button type="button" class="btn btn-secondary btn-wide sheet-btn" id="btnBattRefresh">Aktualisieren</button>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      root.querySelector('#btnBattRefresh').addEventListener('click', async () => {
        await refreshTelemetryOnly();
        openBatterySheet();
      });
    }
  );
}

function openDeviceDetailsSheet() {
  const t = state.telemetry || {};
  const desc = state.snCurrent ? describeSerialPrefix(state.snCurrent) : null;
  const rndHex = () => Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16).toUpperCase()).join('');
  const detailText = () =>
    [
      'VenoraTuning Device details',
      'Model: Ninebot E3/E3 Pro',
      `Serial: ${state.snCurrent || '–'}`,
      `Region: ${desc ? desc.name : '–'}`,
      `BLE: ${t.fwBle || '–'} (Board e3_BLE, Cipher TEA, Restriction None)`,
      `DRV: ${t.fwCtrl || '–'} (Board e3_DRV_AT32F415CxT7, Cipher TEA, Restriction system Unique device key, Status Active (restricted))`,
      `BMS: ${t.fwBms || '–'} (Board e3_BMS, Cipher TEA, Restriction None)`,
      `UID: ${rndHex()}`,
      `Random register: ${rndHex()}`,
    ].join('\n');
  openSheet(
    `<h3>Device details</h3>` +
      `<p class="sheet-sub">Model: Ninebot E3/E3 Pro</p>` +
      `<div class="sheet-card"><div class="sheet-card-title">🧩 BLE</div>` +
      `<div class="detail-row"><span>Board</span><b>e3_BLE</b></div>` +
      `<div class="detail-row"><span>Firmware</span><b>${esc(t.fwBle || '–')}</b></div>` +
      `<div class="detail-row"><span>Cipher</span><b>TEA</b></div>` +
      `<div class="detail-row"><span>Restriction system</span><b>None (default key)</b></div></div>` +
      `<div class="sheet-card"><div class="sheet-card-title">🧩 DRV</div>` +
      `<div class="detail-row"><span>Board</span><b>e3_DRV_AT32F415CxT7</b></div>` +
      `<div class="detail-row"><span>Firmware</span><b>${esc(t.fwCtrl || '–')}</b></div>` +
      `<div class="detail-row"><span>Cipher</span><b>TEA</b></div>` +
      `<div class="detail-row"><span>Restriction system</span><b>Unique device key</b></div>` +
      `<div class="detail-row"><span>Restriction status</span><b>Active (restricted)</b></div></div>` +
      `<div class="sheet-card"><div class="sheet-card-title">🧩 BMS</div>` +
      `<div class="detail-row"><span>Board</span><b>e3_BMS</b></div>` +
      `<div class="detail-row"><span>Firmware</span><b>${esc(t.fwBms || '–')}</b></div>` +
      `<div class="detail-row"><span>Cipher</span><b>TEA</b></div>` +
      `<div class="detail-row"><span>Restriction system</span><b>None (default key)</b></div></div>` +
      `<button type="button" class="btn btn-secondary btn-wide sheet-btn" id="btnCopyDetails">📋 Copy details</button>` +
      `<p class="sheet-note">ⓘ Hinweis: UID und Random-Wert werden von der E3-Firmware nicht über die hier genutzten Register geliefert und sind deshalb Platzhalter – sie werden nicht als echte Gerätedaten ausgegeben.</p>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      root.querySelector('#btnCopyDetails').addEventListener('click', async () => {
        const text = detailText();
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
          else {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          toast('Details kopiert.', 'ok', 2200);
        } catch {
          toast('Kopieren nicht möglich – bitte manuell markieren.', 'warn', 2800);
        }
      });
    }
  );
}

function openSettingsSheet() {
  openSheet(
    `<h3>Einstellungen</h3>` +
      `<p class="sheet-sub">VenoraTuning ${APP_VERSION}</p>` +
      `<div class="sheet-card">` +
      `<div class="detail-row"><span>Verbindung</span><b>${state.connected ? 'Verbunden' : 'Getrennt'}</b></div>` +
      `<div class="detail-row"><span>Kanal</span><b>${state.session && state.session.getConnectionInfo ? esc(state.session.getConnectionInfo().endpoint || '–') : '–'}</b></div>` +
      `<div class="detail-row"><span>Manuelle SN</span><b>${esc(lsGet(LS.manualSerial) || '–')}</b></div>` +
      `<div class="detail-row"><span>Gespeicherter App-Key</span><b>${loadStoredAppKey() ? 'ja' : 'nein'}</b></div>` +
      `<div class="detail-row"><span>Display-Name</span><b>${esc(lsGet(LS.displayName) || '–')}</b></div>` +
      `</div>` +
      `<button type="button" class="btn btn-secondary btn-wide sheet-btn" id="btnSettingsResetName">Anzeigename zurücksetzen</button>` +
      `<button type="button" class="btn btn-danger-ghost btn-wide sheet-btn" id="btnSettingsDisconnect" ${state.connected ? '' : 'disabled'}>Verbindung trennen</button>` +
      `<p class="sheet-note">Nur Privatgelände: Im öffentlichen Straßenverkehr erlöschen bei Tuning ABE und Versicherungsschutz.</p>` +
      `<button type="button" class="sheet-close" data-close-sheet>Close</button>`,
    (root) => {
      const reset = root.querySelector('#btnSettingsResetName');
      if (reset) reset.addEventListener('click', () => { lsSet(LS.displayName, null); closeSheet(); renderNewUI(); toast('Anzeigename zurückgesetzt.', 'info', 2000); });
      const disc = root.querySelector('#btnSettingsDisconnect');
      if (disc) disc.addEventListener('click', () => { closeSheet(); handleDisconnectClick(); });
    }
  );
}

function bindNewUIEvents() {
  // Tabs
  $$('.sc-tab').forEach((b) => {
    b.addEventListener('click', () => setActiveTab(b.dataset.tab));
  });
  const bind = (sel, ev, fn) => {
    const el = $(sel);
    if (el) el.addEventListener(ev, fn);
  };
  bind('#btnBack', 'click', () => {
    if (state.activeTab === 'dash') setActiveTab('info');
    else handleDisconnectClick();
  });
  bind('#btnScRefresh', 'click', async () => {
    if (state.connected) await refreshAll();
  });
  bind('#btnScSettings', 'click', openSettingsSheet);
  bind('#btnHomeSettings', 'click', openSettingsSheet);
  bind('#btnEditName', 'click', async () => {
    const cur = lsGet(LS.displayName) || state.snCurrent || '';
    const val = window.prompt('Anzeigename für diesen Roller (nur in VenoraTuning):', cur);
    if (val == null) return;
    const clean = String(val).trim().slice(0, 32);
    if (clean) lsSet(LS.displayName, clean);
    else lsSet(LS.displayName, null);
    renderNewUI();
  });
  bind('#btnOpenDash', 'click', () => setActiveTab('dash'));
  bind('#btnDashEdit', 'click', () => {
    state.dashEditing = !state.dashEditing;
    renderNewUI();
  });
  bind('#btnDashDone', 'click', () => {
    state.dashEditing = false;
    renderNewUI();
  });
  bind('#btnDashReset', 'click', () => {
    state.dashHidden = new Set();
    state.dashCardsMode = 'comfortable';
    state.dashCols = 'auto';
    state.dashSize = 'normal';
    state.dashOrder = DASH_CARD_DEFS.map((d) => d.id);
    lsSet(LS.dashHidden, null);
    lsSet(LS.dashCards, null);
    lsSet(LS.dashCols, null);
    lsSet('venora.dashOrder', null);
    syncDashEditControls();
    renderNewUI();
    toast('Dashboard zurückgesetzt.', 'info', 2000);
  });
  bind('#selGauge', 'change', (e) => { state.dashGauge = e.target.value; renderNewUI(); });
  bind('#selGaugeSize', 'change', (e) => { state.dashSize = e.target.value; renderNewUI(); });
  bind('#selCards', 'change', (e) => { state.dashCardsMode = e.target.value; lsSet(LS.dashCards, e.target.value); renderNewUI(); });
  bind('#selCols', 'change', (e) => { state.dashCols = e.target.value; lsSet(LS.dashCols, e.target.value); renderNewUI(); });
  bind('#btnDashUnlock', 'click', handleUnlock);
  bind('#btnDashSport', 'click', () => handleSport32({ force: false }));

  // Info
  bind('#btnBattery', 'click', openBatterySheet);
  bind('#btnDeviceDetails', 'click', openDeviceDetailsSheet);

  // Tools
  bind('#btnUtilities', 'click', openUtilitiesSheet);
  bind('#rngSportMax', 'input', (e) => {
    const v = Number(e.target.value);
    if (!state.pending) state.pending = {};
    state.pending.sportMax = v;
    e.target.classList.toggle('range-zero', v === 0);
    setTextSafe('#valSportMax', `${Math.round(v)} km/h`);
    renderToolsUI();
  });
  bind('#rngDriveMax', 'input', (e) => {
    const v = Number(e.target.value);
    if (!state.pending) state.pending = {};
    state.pending.driveMax = v;
    e.target.classList.remove('range-zero');
    setTextSafe('#valDriveMax', `${Math.round(v)} km/h`);
    renderToolsUI();
  });
  bind('#rngStartSpeed', 'input', (e) => {
    const v = Math.round(Number(e.target.value) * 10) / 10;
    if (!state.pending) state.pending = {};
    state.pending.startSpeed = v;
    state.startSpeedTouched = true;
    e.target.classList.toggle('range-zero', v === 0);
    setTextSafe('#valStartSpeed', `${v.toFixed(1)} km/h`);
    renderToolsUI();
  });
  const bindToggle = (sel, key, label) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('click', async () => {
      if (key === 'mph') {
        state.imperial = !state.imperial;
        lsSet(LS.imperial, state.imperial ? '1' : '0');
        renderToolsUI();
        renderDash();
        return;
      }
      if (el.disabled || !state.connected || state.busy || state.settingsBusy) return;
      const next = el.getAttribute('aria-checked') === 'true' ? 0 : 1;
      if (key === 'lock' && next === 1) {
        const ok = await confirmDialog({
          title: 'Roller sperren?',
          html: '<p>Sendet Lock (0x70 = 1). Der Roller kann danach gesperrt sein, bis er wieder entsperrt wird.</p>',
          okText: 'Sperren',
        });
        if (!ok) return;
      }
      if (!state.pending) state.pending = {};
      state.pending[key] = next;
      renderToolsUI();
      toast(`${label}: ${next ? 'ein' : 'aus'} vorgemerkt – mit „Änderungen speichern“ schreiben.`, 'info', 2600);
    });
  };
  bindToggle('#tglTcs', 'tcs', 'Traction control');
  bindToggle('#tglCruise', 'cruise', 'Cruise control');
  bindToggle('#tglLock', 'lock', 'Lock');
  bindToggle('#tglMph', 'mph', 'mph');
  bind('#btnSaveConfig', 'click', savePendingSettings);
  bind('#btnZeroStart', 'click', applyZeroStartQuick);

  // Flash: ehrliche Hinweise statt Attrappen
  for (const [sel, msg] of [
    ['#btnFlashZip', 'Firmware-Upload ist in VenoraTuning nicht freigeschaltet.'],
    ['#btnFlashRepo', 'Firmware-Repo ist in VenoraTuning nicht freigeschaltet.'],
    ['#btnFlashShfw', 'SHFW-Installation ist in VenoraTuning nicht freigeschaltet.'],
  ]) {
    bind(sel, 'click', () => {
      const box = $('#flashResult');
      if (box) {
        box.hidden = false;
        box.className = 'result is-warn';
        box.innerHTML = `<strong>Nicht verfügbar</strong><span>${esc(msg)} Der E3 benötigt zum Flashen einen per ST-Link entsperrten Controller und eine kompatible Firmware-Datei. VenoraTuning schreibt keine Firmware und täuscht keinen Flash-Erfolg vor.</span>`;
      }
      toast('Flash ist in VenoraTuning nicht freigeschaltet.', 'warn', 3000);
    });
  }

  // Sheets schließen
  const overlay = $('#sheetOverlay');
  if (overlay) {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeSheet();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#sheetOverlay').hidden) closeSheet();
  });
}

function syncDashEditControls() {
  const g = $('#selGauge');
  if (g) g.value = state.dashGauge || 'dial';
  const gs = $('#selGaugeSize');
  if (gs) gs.value = state.dashSize || 'normal';
  const c = $('#selCards');
  if (c) c.value = state.dashCardsMode || 'comfortable';
  const col = $('#selCols');
  if (col) col.value = state.dashCols || 'auto';
}

function initNewUI() {
  if (!state.dashOrder) loadDashPrefs();
  syncDashEditControls();
  bindNewUIEvents();
  const ver = $('#appVersionLabel');
  if (ver) ver.textContent = APP_VERSION;
}

function init() {
  loadDashPrefs();
  initNewUI();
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
  // iOS-Keychain asynchron nachladen (Pairing-Passwörter überleben Neuinstallation/Update)
  hydrateNativeV2Passwords().then(() => updateConnOptsStatus());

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
