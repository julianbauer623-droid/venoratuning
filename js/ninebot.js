/**
 * VenoraTuning – Web-Bluetooth-Transport & Ninebot-Session
 *
 * Unterstützt:
 *  - Klassisches NinebotCrypto ("Miauth") auf dem Nordic-UART-Service (E3 / E3 Pro / E2)
 *    inkl. optionalem App-Key-Modus (Segway-App-Key "_decrypt", Quelladresse 0x3E)
 *  - Encryption2-Fallback (Gen2 5A A5 / Gen3 5A B5) auf dem Ninebot-Custom-Service
 *
 * Alle Funktionen sind abhängigkeitsfrei und laufen komplett im Browser (Bluefy/iOS).
 * Für Node-Tests kann jede Link-Implementierung mit { connect, useEndpoint, setDataHandler, write, disconnect }
 * übergeben werden (siehe tests/sim-scooter.mjs).
 */

import {
  UUIDS,
  OPTIONAL_SERVICES,
  BOARD,
  CMD,
  NbCryptoClassic,
  NbCryptoV2,
  buildPlainFrame,
  parsePlainFrame,
  generatePassword,
  randomAppKey,
  FW_DATA,
} from './protocol.js';
import {
  bytesToHex,
  bytesToAscii,
  asciiToBytes,
  concatBytes,
  hexToBytes,
  u16le,
} from './crypto.js';

export { UUIDS, OPTIONAL_SERVICES, BOARD, CMD };

export class NinebotTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NinebotTimeoutError';
  }
}

export class NinebotAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NinebotAuthError';
  }
}

const hex2 = (n) => (n & 0xff).toString(16).toUpperCase().padStart(2, '0');

// ---------------------------------------------------------------------------
// Web-Bluetooth-Link (Bluefy / Chrome)
// ---------------------------------------------------------------------------

export class WebBluetoothLink {
  constructor(device) {
    this.kind = 'webble';
    this.device = device;
    this.server = null;
    this.services = new Map();
    this.endpoints = new Map();
    this.activeKey = null;
    this.active = null;
    this.dataHandler = null;
    this.gattName = '';
    this.gattNameError = '';
    this.advertisedName = (device.name || '').trim();
    this.writeMode = 'auto'; // 'auto' | 'nr' (ohne Antwort) | 'wr' (mit Antwort)
    this.onDisconnect = null;
    this._gattDisconnectAttached = false;
    this._notifyChars = [];
    this._onGattDisconnect = () => {
      if (typeof this.onDisconnect === 'function') this.onDisconnect();
    };
    this._onNotify = (event) => {
      const v = event.target.value;
      if (!v) return;
      const buf = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      const copy = new Uint8Array(buf);
      if (this.dataHandler) this.dataHandler(copy);
    };
  }

  setDataHandler(cb) {
    this.dataHandler = cb;
  }

  /** 'nr' = nur ohne Antwort, 'wr' = nur mit Antwort, alles andere = automatisch. */
  setWriteMode(mode) {
    this.writeMode = mode === 'nr' || mode === 'wr' ? mode : 'auto';
  }

  isConnected() {
    return Boolean(this.device && this.device.gatt && this.device.gatt.connected);
  }

  async connect() {
    if (!this.device || !this.device.gatt) throw new Error('Kein Bluetooth-Gerät ausgewählt');
    // Zustand einer evtl. vorherigen Verbindung verwerfen (Reconnect nach Neustart)
    await this._stopNotifications();
    this.active = null;
    this.activeKey = null;
    this.endpoints = new Map();
    this.server = await this.device.gatt.connect();
    if (!this._gattDisconnectAttached && typeof this.device.addEventListener === 'function') {
      this.device.addEventListener('gattserverdisconnected', this._onGattDisconnect);
      this._gattDisconnectAttached = true;
    }
    let services = [];
    try {
      services = await this.server.getPrimaryServices();
    } catch {
      services = [];
    }
    this.services = new Map();
    for (const s of services) this.services.set(String(s.uuid).toLowerCase(), s);
    // Fallback für Web-Bluetooth-Stacks (v. a. Bluefy/iOS), die ohne Filter nicht alle
    // Dienste liefern: fehlende Ninebot-/Standard-Dienste gezielt nachfragen.
    for (const uuid of OPTIONAL_SERVICES) {
      const key = String(uuid).toLowerCase();
      if (this.services.has(key)) continue;
      try {
        const svc = await this.server.getPrimaryService(uuid);
        if (svc) this.services.set(key, svc);
      } catch {
        // Dienst nicht vorhanden – der nächste Kandidat wird probiert.
      }
    }

    // 1) Nordic UART (Ninebot: klassisches Protokoll, Encryption2 Gen2 und bei E3/F3 auch Gen3)
    const nus = this.services.get(UUIDS.NUS_SERVICE);
    if (nus) {
      try {
        const write = await nus.getCharacteristic(UUIDS.NUS_WRITE);
        const notify = await nus.getCharacteristic(UUIDS.NUS_NOTIFY);
        this.endpoints.set('classicNus', { write, notify, service: nus });
      } catch {
        // unvollständiger Service – anderen Endpunkt versuchen
      }
    }

    // 2) Ninebot Custom Service (Encryption2 / Gen3)
    const nb = this.services.get(UUIDS.NB_SERVICE);
    if (nb) {
      try {
        const chars = await nb.getCharacteristics();
        let write = null;
        let notify = null;
        for (const c of chars) {
          const u = String(c.uuid).toLowerCase();
          if (u === UUIDS.NB_WRITE) write = c;
          if (u === UUIDS.NB_NOTIFY) notify = c;
        }
        if (!write) write = chars.find((c) => c.properties && (c.properties.writeWithoutResponse || c.properties.write)) || null;
        if (!notify) notify = chars.find((c) => c.properties && (c.properties.notify || c.properties.indicate)) || null;
        if (write && notify) this.endpoints.set('nb', { write, notify, service: nb });
      } catch {
        // ignorieren
      }
    }

    // 3) Alle Notify-Characteristics beider Ninebot-Services abonnieren (wie die Referenz-
    //    Implementierung): manche Firmware antwortet auf einem anderen Kanal als erwartet.
    await this._subscribeNotifications();

    // 4) GATT-Gerätename (0x2A00) lesen – bei neueren Modellen (E3, F3, Max G3 …) die
    //    Seriennummer und damit der Encryption2-Schlüssel; der Werbename ist dort nur „KickScooter“.
    const gn = await this._readGattName();
    this.gattName = gn.name;
    this.gattNameError = gn.error;

    return {
      endpoints: [...this.endpoints.keys()],
      gattName: this.gattName,
      gattNameError: this.gattNameError,
      advertisedName: this.advertisedName,
    };
  }

  /** Abonniert alle notify/indicate-Characteristics von NUS + NB; Fehler werden einzeln ignoriert. */
  async _subscribeNotifications() {
    this._notifyChars = [];
    const tryChar = async (ch) => {
      if (!ch || this._notifyChars.includes(ch)) return;
      try {
        ch.addEventListener('characteristicvaluechanged', this._onNotify);
        await ch.startNotifications();
        this._notifyChars.push(ch);
      } catch {
        try {
          ch.removeEventListener('characteristicvaluechanged', this._onNotify);
        } catch {
          // egal
        }
      }
    };
    for (const key of ['classicNus', 'nb']) {
      const ep = this.endpoints.get(key);
      if (!ep) continue;
      const svc = ep.service;
      let chars = [];
      if (svc && typeof svc.getCharacteristics === 'function') {
        try {
          chars = await svc.getCharacteristics();
        } catch {
          chars = [];
        }
      }
      let any = false;
      for (const c of chars) {
        const p = c.properties || {};
        if (p.notify || p.indicate) {
          await tryChar(c);
          any = true;
        }
      }
      if (!any) await tryChar(ep.notify);
    }
  }

  async _stopNotifications() {
    const list = this._notifyChars || [];
    this._notifyChars = [];
    for (const ch of list) {
      try {
        ch.removeEventListener('characteristicvaluechanged', this._onNotify);
      } catch {
        // egal
      }
      try {
        await ch.stopNotifications();
      } catch {
        // egal
      }
    }
  }

  /**
   * Liest den GATT-Gerätenamen (0x2A00) mit mehreren Anläufen. Fehler werden zurückgegeben
   * (nicht verschluckt), damit die Oberfläche sie anzeigen kann.
   */
  async _readGattName() {
    const GA = '00001800-0000-1000-8000-00805f9b34fb';
    const NAME = UUIDS.DEVICE_NAME;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(200);
      try {
        let ga = this.services.get(GA) || null;
        if (!ga) {
          try {
            ga = await this.server.getPrimaryService(GA);
          } catch {
            ga = null;
          }
        }
        let ch = null;
        if (ga) {
          try {
            ch = await ga.getCharacteristic(NAME);
          } catch {
            ch = null;
          }
          if (!ch && typeof ga.getCharacteristics === 'function') {
            try {
              const chars = await ga.getCharacteristics();
              ch = chars.find((c) => String(c.uuid).toLowerCase() === NAME) || null;
            } catch {
              ch = null;
            }
          }
        }
        if (!ch) {
          // Notnagel: alle Services nach 0x2A00 durchsuchen
          try {
            for (const s of this.services.values()) {
              if (s === ga || typeof s.getCharacteristics !== 'function') continue;
              const chars = await s.getCharacteristics();
              const hit = chars.find((c) => String(c.uuid).toLowerCase() === NAME);
              if (hit) {
                ch = hit;
                break;
              }
            }
          } catch {
            // ignorieren
          }
        }
        if (!ch) throw new Error('Characteristic 0x2A00 nicht gefunden');
        const val = await ch.readValue();
        const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
        let text = '';
        try {
          text = new TextDecoder('utf-8').decode(bytes);
        } catch {
          for (const b of bytes) text += String.fromCharCode(b);
        }
        text = text.replace(/\0/g, '').trim();
        if (!text) throw new Error('0x2A00 ist leer');
        return { name: text, error: '' };
      } catch (e) {
        lastErr = e;
      }
    }
    // Fallback: Seriennummer aus Device Information (0x2A25) – manche Stacks verweigern 0x2A00,
    // erlauben aber das Lesen der Seriennummer-Characteristic.
    const DI = '0000180a-0000-1000-8000-00805f9b34fb';
    const SERIAL = '00002a25-0000-1000-8000-00805f9b34fb';
    try {
      const di = this.services.get(DI) || null;
      const list = [];
      if (di) list.push(di);
      for (const s of this.services.values()) if (s !== di) list.push(s);
      for (const s of list) {
        if (typeof s.getCharacteristics !== 'function') continue;
        let chars = [];
        try {
          chars = await s.getCharacteristics();
        } catch {
          continue;
        }
        const ch = chars.find((c) => String(c.uuid).toLowerCase() === SERIAL);
        if (!ch) continue;
        const val = await ch.readValue();
        const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
        let text = '';
        try {
          text = new TextDecoder('utf-8').decode(bytes);
        } catch {
          for (const b of bytes) text += String.fromCharCode(b);
        }
        text = text.replace(/\0/g, '').trim();
        if (text) return { name: text, error: '' };
      }
    } catch {
      // ignorieren
    }
    return { name: '', error: (lastErr && lastErr.message) || String(lastErr || 'unbekannter Fehler') };
  }

  async useEndpoint(key) {
    const ep = this.endpoints.get(key);
    if (!ep) throw new Error(`GATT-Endpunkt "${key}" ist am Gerät nicht verfügbar`);
    this.activeKey = key;
    this.active = ep;
    // Falls beim Abonnieren etwas schiefging: Notify-Characteristic dieses Endpunkts nachziehen
    if (!this._notifyChars.includes(ep.notify)) {
      try {
        ep.notify.addEventListener('characteristicvaluechanged', this._onNotify);
        await ep.notify.startNotifications();
        this._notifyChars.push(ep.notify);
      } catch {
        // egal
      }
    }
    return ep;
  }

  async write(bytes, mode = null) {
    if (!this.active) throw new Error('Kein GATT-Endpunkt aktiv');
    const ch = this.active.write;
    const want = mode || this.writeMode || 'auto';
    // WICHTIG (E2/E3-Eigenheit): Jeder Frame muss als EIN GATT-Write raus.
    // iOS handelt ~185 Byte MTU aus; Ninebot-Frames sind klein (< 80 B).
    const maxChunk = 180;
    const canNr = typeof ch.writeValueWithoutResponse === 'function';
    const canWr = typeof ch.writeValueWithResponse === 'function' || typeof ch.writeValue === 'function';
    const writeWr = async (chunk) => {
      if (typeof ch.writeValueWithResponse === 'function') await ch.writeValueWithResponse(chunk);
      else await ch.writeValue(chunk);
    };
    for (let off = 0; off < bytes.length; off += maxChunk) {
      const chunk = bytes.slice(off, off + maxChunk);
      if (want === 'wr') {
        if (!canWr) throw new Error('Write-Characteristic unterstützt kein Schreiben mit Antwort');
        await writeWr(chunk);
        continue;
      }
      if (want === 'nr') {
        if (!canNr) throw new Error('Write-Characteristic unterstützt kein Schreiben ohne Antwort');
        await ch.writeValueWithoutResponse(chunk);
        continue;
      }
      // 'auto': zuerst ohne Antwort (wie die offizielle App), bei Fehler mit Antwort
      if (canNr) {
        try {
          await ch.writeValueWithoutResponse(chunk);
          continue;
        } catch (e) {
          if (!canWr) throw e;
        }
      }
      if (!canWr) throw new Error('Write-Characteristic unterstützt keine Schreibmethode');
      await writeWr(chunk);
    }
  }

  async disconnect() {
    await this._stopNotifications();
    this.active = null;
    this.activeKey = null;
    try {
      if (this.device && this.device.gatt && this.device.gatt.connected) {
        this.device.gatt.disconnect();
      }
    } catch {
      // egal
    }
  }
}

// ---------------------------------------------------------------------------
// NinebotSession
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class NinebotSession {
  /**
   * @param {object} link  WebBluetoothLink oder Mock-Link (gleiche Methoden)
   * @param {object} opts
   *   log(dir, text, hex?)   – optionaler Logger ("tx"|"rx"|"info"|"warn"|"error")
   *   onPairPrompt(info)     – Callback, wenn der Nutzer den Power-Knopf drücken soll (klassisch)
   *   onPairDone()           – Pairing abgeschlossen/abgebrochen
   *   pairTimeoutMs          – Zeitfenster für Power-Knopf (Default 60000)
   *   appKey                 – Uint8Array(16) | null  (Segway-App-Key "_decrypt")
   *   boundToApp             – bool (App-Key-Modus: SRC 0x3E, kein PING)
   *   savedAppKey            – Uint8Array(16) | null  (persistierter eigener App-Key)
   *   savedV2Password        – Uint8Array(16) | null  (persistiertes Encryption2-Passwort)
   *   onV2Password(pwd)      – Callback zum Persistieren
   *   onClassicAppKey(key)   – Callback zum Persistieren des eigenen App-Keys
   *   lock                   – optionales Promise-basiertes Mutex (nicht nötig, Operationen laufen sequentiell)
   */
  constructor(link, opts = {}) {
    this.link = link;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.onPairPrompt = typeof opts.onPairPrompt === 'function' ? opts.onPairPrompt : null;
    this.onPairDone = typeof opts.onPairDone === 'function' ? opts.onPairDone : null;
    this.pairTimeoutMs = opts.pairTimeoutMs || 60000;
    this.externalAppKey = opts.appKey || null;
    this.boundToApp = Boolean(opts.boundToApp && opts.appKey);
    this.savedAppKey = opts.savedAppKey || null;
    this.savedV2Password = opts.savedV2Password || null;
    // Weitere gespeicherte Encryption2-Pairing-Passwörter (z. B. unter einer früheren
    // Geräte-ID oder seriennummernbasiert). Werden als zusätzliche AUTH-Kandidaten probiert.
    this.extraV2Passwords = Array.isArray(opts.extraV2Passwords)
      ? opts.extraV2Passwords.filter((p) => p && p.length === 16)
      : [];
    // Externes Encryption2-Pairing-Passwort (z. B. aus der Segway-App / <SERIAL>_decrypt)
    this.pairingPassword = opts.pairingPassword || null;
    // Manuell eingetragene Seriennummer (wenn der GATT-Name 0x2A00 nicht lesbar ist)
    this.manualSerial = String(opts.manualSerial || '').trim();
    this.onV2Password = typeof opts.onV2Password === 'function' ? opts.onV2Password : null;
    this.onClassicAppKey = typeof opts.onClassicAppKey === 'function' ? opts.onClassicAppKey : null;

    this.proto = null; // 'classic' | 'v2'
    this.crypto = null;
    this.source = BOARD.PC;
    this.endpointKey = null;
    this.connected = false;
    this.authenticated = false;
    this.serial = '';
    this.scooterName = '';
    this.transportInfo = {};
    this.usedAppKeyMode = false;
    this.keySource = ''; // 'gatt' | 'advertised' | 'manual' – woher der Handshake-Schlüssel kam
    this._v2AuthParam = null;
    this._recentTx = [];
    this._rxUndecryptable = 0;
    // Timeouts für Encryption2-AUTH (Referenz: 4 s AUTH, 8 s SET_PWD-Nachtrag)
    this.authTimeoutMs = opts.authTimeoutMs || 4000;
    this.reassertTimeoutMs = opts.reassertTimeoutMs || 8000;

    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];
    this._waiter = null;
  }

  /** Wie viele führende Bytes von `raw` sind ein Echo eines unserer zuletzt gesendeten Frames? */
  _echoLength(raw) {
    for (const sent of this._recentTx) {
      let common = 0;
      const n = Math.min(sent.length, raw.length);
      while (common < n && sent[common] === raw[common]) common++;
      if (common === sent.length) return common;
      if (
        common >= 9 &&
        common + 1 < raw.length &&
        raw[common] === 0x5a &&
        (raw[common + 1] === 0xa5 || raw[common + 1] === 0xb5)
      ) {
        return common;
      }
    }
    return 0;
  }

  // ---- Low-Level RX/TX ----------------------------------------------------

  _handleData(chunk) {
    this._rxBuf = concatBytes(this._rxBuf, chunk);
    this._drainRx();
  }

  _drainRx() {
    // Maximal viele Frames aus dem Puffer extrahieren; bei ungültigem Kandidaten 1 Byte weiterrücken.
    let guard = 0;
    while (guard++ < 256) {
      const buf = this._rxBuf;
      if (buf.length < 2) return;
      // Sync-Paar suchen (5A A5 oder 5A B5)
      let start = -1;
      for (let i = 0; i + 1 < buf.length; i++) {
        if (buf[i] === 0x5a && (buf[i + 1] === 0xa5 || buf[i + 1] === 0xb5)) {
          start = i;
          break;
        }
      }
      if (start < 0) {
        // Letztes Byte behalten, falls es ein 0x5A ist
        this._rxBuf = buf[buf.length - 1] === 0x5a ? buf.slice(buf.length - 1) : new Uint8Array(0);
        return;
      }
      if (start > 0) {
        this._rxBuf = buf.slice(start);
      }
      const b = this._rxBuf;
      if (b.length < 3) return;
      const total = b[2] + 13; // Wire-Länge = LEN + 13 (7 Header + LEN + 6 Tail)
      if (b.length < total) return;
      const wire = b.slice(0, total);
      // Eigene Echos (z. B. UART-Rückspiegelung) vor dem Entschlüsseln erkennen – nach einem
      // Schlüsselwechsel wären sie sonst „unentschlüsselbar“ und würden als fremde Antwort zählen.
      if (this.proto === 'v2') {
        const echo = this._echoLength(wire);
        if (echo > 0) {
          this._rxBuf = b.slice(echo);
          continue;
        }
      }
      let dec = null;
      try {
        dec = this._decryptWire(wire);
      } catch {
        dec = null;
      }
      if (!dec) {
        if (this.proto === 'v2') this._rxUndecryptable++;
        // Fehl-Sync (z. B. 5A A5 innerhalb von Chiffretext): ein Byte weiter und neu suchen
        this._rxBuf = b.slice(1);
        continue;
      }
      this._rxBuf = b.slice(total);
      const pkt = parsePlainFrame(dec.plain);
      if (!pkt) continue;
      this.log('rx', `src=${hex2(pkt.src)} dst=${hex2(pkt.dst)} cmd=${hex2(pkt.cmd)} idx=${hex2(pkt.index)} len=${pkt.len}`, bytesToHex(dec.plain));
      // Eigene Echos (Quelladresse == unsere Adresse) ignorieren
      if (pkt.src === this.source) continue;
      this._pushPacket(pkt);
    }
  }

  _pushPacket(pkt) {
    if (this._waiter && this._waiter.predicate(pkt)) {
      const w = this._waiter;
      this._waiter = null;
      if (w.timer) clearTimeout(w.timer);
      w.resolve(pkt);
      return;
    }
    this._rxQueue.push(pkt);
    if (this._rxQueue.length > 64) this._rxQueue.shift();
  }

  _waitPacket(predicate, timeoutMs) {
    // Zuerst im Backlog suchen
    for (let i = 0; i < this._rxQueue.length; i++) {
      if (predicate(this._rxQueue[i])) {
        return Promise.resolve(this._rxQueue.splice(i, 1)[0]);
      }
    }
    return new Promise((resolve) => {
      // Falls noch ein alter Waiter existiert: auflösen
      if (this._waiter) {
        const old = this._waiter;
        this._waiter = null;
        if (old.timer) clearTimeout(old.timer);
        old.resolve(null);
      }
      const waiter = { predicate, resolve: null, timer: null };
      waiter.timer = setTimeout(() => {
        if (this._waiter === waiter) {
          this._waiter = null;
          resolve(null);
        }
      }, Math.max(1, timeoutMs));
      waiter.resolve = (pkt) => {
        if (waiter.timer) clearTimeout(waiter.timer);
        resolve(pkt);
      };
      this._waiter = waiter;
    });
  }

  _decryptWire(wire) {
    if (!this.crypto) return null;
    if (this.proto === 'classic') {
      return this.crypto.decrypt(wire);
    }
    const r = this.crypto.decrypt(wire);
    if (!r || r.rc !== 0) return null;
    return { plain: r.plain };
  }

  _encryptPlain(plain) {
    const wire = this.crypto.encrypt(plain);
    this._recentTx.push(wire);
    if (this._recentTx.length > 3) this._recentTx.shift();
    this.log('tx', `src=${hex2(plain[3])} dst=${hex2(plain[4])} cmd=${hex2(plain[5])} idx=${hex2(plain[6])} len=${plain[2]}`, bytesToHex(wire));
    return wire;
  }

  // ---- Request/Response ---------------------------------------------------

  /**
   * Sendet einen Klartext-Frame (ggf. mehrfach) und wartet auf die passende Antwort.
   * @returns {Promise<{src:number,dst:number,cmd:number,index:number,len:number,data:Uint8Array}>}
   */
  async _exchange(plain, { expectCmd = null, matchIndex = null, timeoutMs = 2500, retries = 2 } = {}) {
    const reqCmd = plain[5];
    const target = plain[4];
    const src = plain[3];
    const idx = plain[6];
    let eCmd = expectCmd;
    if (eCmd === null) {
      if (reqCmd === CMD.READ) eCmd = CMD.READ_ACK;
      else if (reqCmd === CMD.WRITE) eCmd = CMD.WRITE_ACK;
      else eCmd = reqCmd;
    }
    // READ/WRITE-Antworten tragen denselben Index; Kommandos > 0x05: Index frei (PING/PAIR prüft der Aufrufer)
    const useIndex = matchIndex !== null ? matchIndex : reqCmd <= 0x05;
    const predicate = (p) =>
      p.src === target && p.dst === src && p.cmd === eCmd && (!useIndex || p.index === idx);

    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let wire;
      try {
        wire = this._encryptPlain(plain);
      } catch (e) {
        throw new NinebotAuthError(`Verschlüsselung fehlgeschlagen: ${e.message}`);
      }
      try {
        await this.link.write(wire);
      } catch (e) {
        lastErr = e;
        this.log('warn', `GATT-Write fehlgeschlagen (Versuch ${attempt + 1}): ${e.message}`);
        await sleep(200);
        continue;
      }
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const pkt = await this._waitPacket(predicate, remaining);
        if (pkt) return pkt;
      }
      lastErr = new NinebotTimeoutError(`Keine Antwort auf cmd=0x${hex2(reqCmd)} idx=0x${hex2(idx)} (Ziel 0x${hex2(target)})`);
    }
    throw lastErr || new NinebotTimeoutError('Zeitüberschreitung');
  }

  /** Sendet einen Frame ohne Antwort zu erwarten (WRITE_NR / 0x03). */
  async _sendNoReply(plain, { settleMs = 150 } = {}) {
    const wire = this._encryptPlain(plain);
    await this.link.write(wire);
    if (settleMs > 0) await sleep(settleMs);
    return wire;
  }

  // ---- Verbindung & Handshake ---------------------------------------------

  /**
   * Baut die Verbindung auf und authentifiziert sich (Classic zuerst, Encryption2 als Fallback).
   */
  async connect() {
    const info = await this.link.connect();
    this.transportInfo = info || {};
    this.link.setDataHandler((chunk) => this._handleData(chunk));
    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];
    this.log('info', `GATT verbunden: ${JSON.stringify(info)}`);
    await this._connectAny();
    this.connected = true;
    this.authenticated = true;
    return this.getConnectionInfo();
  }

  // ---- Schlüssel- und Namenskandidaten --------------------------------------

  _endpointList() {
    const ep = this.transportInfo && this.transportInfo.endpoints;
    return Array.isArray(ep) ? ep : [];
  }

  /** Sieht der Name wie eine Ninebot-Seriennummer aus (z. B. 1TEB2612A00123)? */
  _looksLikeSerial(s) {
    const t = String(s || '').trim();
    return t.length >= 8 && t.length <= 20 && /^[A-Z0-9]+$/i.test(t) && /\d/.test(t);
  }

  /** Generischer Werbename wie „KickScooter“ / „Ninebot“ / „Segway“ (typisch für E3, E3 Pro, F3, Max G3 …)? */
  _isGenericAdv(name) {
    const s = String(name || '').trim();
    if (!s) return true;
    if (/^kickscooter\b/i.test(s)) return true;
    if (/^(ninebot|segway)([\s_-].*)?$/i.test(s) && !/\d/.test(s)) return true;
    return false;
  }

  _gattNameOk() {
    return String((this.transportInfo && this.transportInfo.gattName) || '').trim().length >= 4;
  }

  /**
   * Liefert die Kandidaten für den Handshake-Namen/Schlüssel in der Reihenfolge, in der sie
   * probiert werden.
   *  - Encryption2 (mode 'v2'): Schlüssel = Seriennummer (GATT 0x2A00 bzw. manuell) → zuerst.
   *  - Klassisch (mode 'classic'): Schlüssel = Werbename; ist der generisch („KickScooter“),
   *    zuerst die Seriennummer.
   */
  _nameCandidates(mode = 'v2') {
    const info = this.transportInfo || {};
    const adv = String(info.advertisedName || '').trim();
    const gattOk = this._gattNameOk();
    const gatt = String(info.gattName || '').trim();
    const manual = String(this.manualSerial || '').trim();
    const advGeneric = this._isGenericAdv(adv);
    const out = [];
    const add = (name, source, label) => {
      if (!name) return;
      if (!out.some((c) => c.name === name)) out.push({ name, source, label });
    };
    const addSerialLike = () => {
      add(manual, 'manual', 'manuelle Seriennummer');
      if (gattOk) add(gatt, 'gatt', 'GATT-Name (0x2A00)');
    };
    const addOther = () => {
      if (gattOk) add(gatt, 'gatt', 'GATT-Name (0x2A00)');
      add(adv, 'advertised', 'Werbename');
      add(manual, 'manual', 'manueller Name');
    };
    const manualIsSerial = this._looksLikeSerial(manual);
    if (mode === 'classic') {
      if (!advGeneric) {
        add(adv, 'advertised', 'Werbename');
        addSerialLike();
        addOther();
      } else {
        addSerialLike();
        add(adv, 'advertised', 'Werbename');
        if (!manualIsSerial) add(manual, 'manual', 'manueller Name');
      }
      return out;
    }
    // Encryption2: Seriennummer-Kandidaten zuerst
    addSerialLike();
    const hasSerialLike = out.length > 0;
    if (hasSerialLike && advGeneric) {
      // Generischer Werbename („KickScooter“) ist bei Encryption2 nie der Schlüssel,
      // wenn die Seriennummer bekannt ist → nicht sinnlos probieren.
    } else {
      add(adv, 'advertised', 'Werbename');
    }
    addOther();
    return out;
  }

  /** Schon bekanntes Encryption2-Pairing-Passwort (App-Eingabe, gespeichert, App-Key)? */
  _v2PasswordCandidates() {
    const out = [];
    const add = (pwd, label) => {
      if (!pwd || pwd.length !== 16) return;
      const hex = bytesToHex(pwd);
      if (!out.some((c) => c.hex === hex)) out.push({ pwd: new Uint8Array(pwd), hex, label });
    };
    add(this.pairingPassword, 'Pairing-Passwort (Eingabe)');
    add(this.savedV2Password, 'gespeichertes Pairing-Passwort');
    for (const extra of this.extraV2Passwords) add(extra, 'gespeichertes Pairing-Passwort (frühere Geräte-ID)');
    add(this.externalAppKey, 'App-Key');
    return out;
  }

  _v2PasswordOk(pwd, serial) {
    if (!pwd || pwd.length !== 16) return;
    const hex = bytesToHex(pwd);
    if (!this.savedV2Password || bytesToHex(this.savedV2Password) !== hex) {
      this.savedV2Password = new Uint8Array(pwd);
      if (this.onV2Password) this.onV2Password(pwd, serial || this.serial || '');
    }
  }

  /** Neigt der Roller eher zu Encryption2 (nur Ninebot-Custom-Service, Seriennummer als Schlüssel)? */
  _preferV2(info) {
    const adv = String((info && info.advertisedName) || '').trim();
    const eps = (info && info.endpoints) || [];
    const gatt = String((info && info.gattName) || '').trim();
    if (eps.includes('nb') && !eps.includes('classicNus')) return true;
    if (this.manualSerial) return true;
    // Generischer Werbename („KickScooter“) + GATT-Name ist eine Seriennummer → neueres Modell.
    // Ist der GATT-Name generisch/unlesbar, kann auch ein klassisches Gerät dahinterstecken.
    if (this._isGenericAdv(adv)) return this._looksLikeSerial(gatt);
    if (/^\d/.test(adv) && this._looksLikeSerial(adv)) return true;
    return false;
  }

  // ---- Verbindungsaufbau -----------------------------------------------------

  /** Probiert alle Protokollpfade in sinnvoller Reihenfolge (bei neueren Modellen V2 zuerst). */
  async _connectAny() {
    const info = this.transportInfo || {};
    const endpoints = (info && info.endpoints) || this._endpointList();
    const errors = [];

    if (endpoints.length === 0) {
      throw new Error(
        'Der Roller stellt weder den Ninebot Nordic-UART-Service noch den Ninebot-Custom-Service bereit. ' +
          'Bitte prüfe, ob du den richtigen Roller (E3 / E3 Pro) ausgewählt hast und ob die offizielle Segway-App geschlossen ist.'
      );
    }

    const adv = String(info.advertisedName || '').trim();
    this.log(
      'info',
      `Roller: Werbename ${adv ? `„${adv}“` : '–'} · GATT-Name (0x2A00) ${
        info.gattName ? `„${info.gattName}“` : `nicht lesbar${info.gattNameError ? ` (${info.gattNameError})` : ''}`
      } · Endpunkte: ${endpoints.join(', ')}`
    );
    if (!info.gattName && this._isGenericAdv(adv) && !this.manualSerial) {
      this.log(
        'warn',
        'Der GATT-Name (Seriennummer) war nicht lesbar und der Werbename ist generisch. ' +
          'Falls der Handshake fehlschlägt: Seriennummer im Bereich „Seriennummer & Pairing-Passwort“ eintragen.'
      );
    }

    const preferV2 = this._preferV2(info);
    const markDone = () => {
      this.connected = true;
      this.authenticated = true;
      return this.getConnectionInfo();
    };

    const tryV2 = async (ep) => {
      if (!endpoints.includes(ep)) return false;
      try {
        await this._connectV2(ep);
        return true;
      } catch (e) {
        errors.push(`Encryption2/${ep}: ${e.message}`);
        this.log('warn', `Encryption2 auf ${ep} fehlgeschlagen: ${e.message}`);
        return false;
      }
    };

    const tryClassic = async () => {
      if (!endpoints.includes('classicNus')) return false;
      try {
        await this._connectClassic('classicNus');
        return true;
      } catch (e) {
        errors.push(`Klassisch: ${e.message}`);
        this.log('warn', `Klassischer Handshake fehlgeschlagen: ${e.message}`);
        return false;
      }
    };

    if (preferV2) {
      // 1) Encryption2 zuerst (E3 / E3 Pro / F3 / Max G3 …): Gen3/Gen2 auf allen Endpunkten
      if (await tryV2('nb')) return markDone();
      if (await tryV2('classicNus')) return markDone();
      // 2) Klassisch (falls das Gerät doch das ältere Protokoll spricht)
      if (await tryClassic()) return markDone();
    } else {
      // 1) Klassisch (Nordic UART) – Primärpfad für ältere Modelle
      if (await tryClassic()) return markDone();
      // 2) Encryption2 auf beiden Endpunkten
      if (await tryV2('nb')) return markDone();
      if (await tryV2('classicNus')) return markDone();
    }

    const generic = this._isGenericAdv(adv);
    const hints = [
      'Kein Handshake erfolgreich.',
      'Mögliche Ursachen:',
      '• Die offizielle Segway-App (oder ein anderes Gerät) hält noch die Bluetooth-Verbindung → App komplett schließen, Bluetooth dort aus.',
      '• Der Roller wartet auf eine Pairing-Bestätigung → beim Verbinden den Power-Knopf drücken, sobald das Pairing-Fenster erscheint (bzw. das gespeicherte Pairing-Passwort der Segway-App eintragen).',
    ];
    if (generic && !info.gattName && !this.manualSerial) {
      hints.push('• Der GATT-Name (Seriennummer) war nicht lesbar → Seriennummer im Bereich „Seriennummer & Pairing-Passwort“ eintragen und erneut verbinden.');
    }
    hints.push(`Details: ${errors.join(' | ')}`);
    throw new NinebotAuthError(hints.join('\n'));
  }

  // ---- Klassisches Protokoll ----------------------------------------------

  async _connectClassic(endpointKey) {
    await this.link.useEndpoint(endpointKey);
    this.endpointKey = endpointKey;
    this.proto = 'classic';
    this.serial = '';
    this.usedAppKeyMode = false;
    if (typeof this.link.setWriteMode === 'function') this.link.setWriteMode('auto');

    const cands = this._nameCandidates('classic');
    let lastErr = null;
    for (const cand of cands) {
      try {
        await this._classicHandshake(cand.name);
        this.scooterName = cand.name;
        this.keySource = cand.source;
        return;
      } catch (e) {
        if (!lastErr || e.priority) lastErr = e;
        this.log('warn', `Klassischer Handshake mit „${cand.name}“ (${cand.label}) fehlgeschlagen: ${e.message}`);
        // Puffer leeren, bevor der nächste Kandidat probiert wird
        this._rxBuf = new Uint8Array(0);
        this._rxQueue = [];
        if (typeof this.link.isConnected === 'function' && !this.link.isConnected()) throw e;
      }
    }
    throw lastErr || new NinebotAuthError('Klassischer Handshake fehlgeschlagen');
  }

  async _classicHandshake(name) {
    const crypto = new NbCryptoClassic(name);
    this.crypto = crypto;
    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];
    this.source = this.boundToApp && this.externalAppKey ? BOARD.PHONE : BOARD.PC;

    // --- INIT (Phase 1) ---
    const initPlain = buildPlainFrame(CMD.INIT, 0x00, new Uint8Array(0), BOARD.BLE, this.source, 0xa5);
    let resp;
    try {
      resp = await this._exchange(initPlain, { timeoutMs: 1800, retries: 1 });
    } catch (e) {
      throw new NinebotTimeoutError(`keine INIT-Antwort (Name „${name}“)`);
    }
    if (resp.data.length < 30) {
      throw new NinebotAuthError(`INIT-Antwort zu kurz (${resp.data.length} Bytes) – falscher Schlüssel oder Modus`);
    }
    const bleKey = resp.data.slice(0, 16);
    const serialBytes = resp.data.slice(16, 30);
    const serial = bytesToAscii(serialBytes, 0, 14).replace(/\0/g, '').trim();
    if (!/^[A-Z0-9]{14}$/i.test(serial)) {
      throw new NinebotAuthError(`INIT-Antwort enthält keine gültige Seriennummer („${serial}“) – falscher Name/Schlüssel`);
    }
    this.serial = serial;
    this.log('info', `INIT ok: Seriennummer ${serial}, BLE-Key empfangen`);
    crypto.setBleData(bleKey);

    // --- App-Key-Modus (wie offizielle App, SRC 0x3E, kein PING) ---
    if (this.boundToApp && this.externalAppKey) {
      crypto.setAppData(this.externalAppKey);
      crypto.it = Math.max(crypto.it, 1);
      const pairPlain = buildPlainFrame(CMD.PAIR, 0x00, asciiToBytes(serial, 14), BOARD.BLE, this.source, 0xa5);
      let pairResp;
      try {
        pairResp = await this._exchange(pairPlain, { timeoutMs: 4000, retries: 1, matchIndex: false });
      } catch {
        throw new NinebotAuthError(
          'App-Key wurde nicht akzeptiert (keine PAIR-Antwort). Prüfe den <SERIAL>_decrypt-Schlüssel aus dem iPhone-Backup.'
        );
      }
      if (pairResp.cmd !== CMD.PAIR || pairResp.index !== 1) {
        throw new NinebotAuthError(`App-Key abgelehnt (Antwort cmd=0x${hex2(pairResp.cmd)}, idx=0x${hex2(pairResp.index)})`);
      }
      this.usedAppKeyMode = true;
      await this._settleSessionKeyClassic(bleKey);
      return;
    }

    // --- Normaler Pairing-Modus (SRC 0x3D) ---
    const appKey = this.classicAppKey || this.savedAppKey || this.externalAppKey || randomAppKey();
    this.classicAppKey = appKey;

    // PING (Phase 2) mit App-Key – Index 1 = bereits gepaart, Index 0 = Pairing nötig
    const pingPlain = buildPlainFrame(CMD.PING, 0x00, appKey, BOARD.BLE, this.source, 0xa5);
    const pingResp = await this._exchange(pingPlain, { timeoutMs: 3000, retries: 2, matchIndex: false });
    if (pingResp.cmd !== CMD.PING) {
      throw new NinebotAuthError(`Unerwartete PING-Antwort cmd=0x${hex2(pingResp.cmd)}`);
    }

    if (pingResp.index === 0) {
      // Noch nicht gepaart → Power-Knopf am Roller drücken
      this.log('info', 'Roller ist noch nicht mit diesem Tool gepaart – warte auf Power-Knopf-Bestätigung …');
      if (this.onPairPrompt) {
        this.onPairPrompt({ serial, timeoutMs: this.pairTimeoutMs, mode: 'classic' });
      }
      const deadline = Date.now() + this.pairTimeoutMs;
      let paired = false;
      let pairDoneSent = false;
      while (Date.now() < deadline) {
        // ~1 s warten, dann PAIR senden und auf PING/PAIR idx=1 lauschen
        await sleep(1000);
        if (Date.now() >= deadline) break;
        if (typeof this.link.isConnected === 'function' && !this.link.isConnected()) break;
        const pairPlain = buildPlainFrame(CMD.PAIR, 0x00, asciiToBytes(serial, 14), BOARD.BLE, this.source, 0xa5);
        const wire = this._encryptPlain(pairPlain);
        try {
          await this.link.write(wire);
        } catch (e) {
          this.log('warn', `PAIR-Write fehlgeschlagen: ${e.message}`);
          continue;
        }
        const confirm = await this._waitPacket(
          (p) =>
            p.src === BOARD.BLE &&
            p.dst === this.source &&
            ((p.cmd === CMD.PING && p.index === 1) || (p.cmd === CMD.PAIR && p.index === 1)),
          1100
        );
        if (confirm) {
          crypto.setAppData(appKey);
          paired = true;
          break;
        }
      }
      if (this.onPairDone) {
        pairDoneSent = true;
        this.onPairDone({ ok: paired });
      }
      if (!paired) {
        // Vielleicht hat der Roller das Pairing ohne Bestätigung akzeptiert (manche Firmwares)
        this.log('warn', 'Keine Pairing-Bestätigung erhalten – teste Session-Schlüssel …');
        try {
          await this._settleSessionKeyClassic(bleKey);
          if (this.onClassicAppKey) this.onClassicAppKey(appKey);
          return;
        } catch {
          throw new NinebotAuthError(
            'Pairing nicht bestätigt. Bitte erneut verbinden und während der Aufforderung den Power-Knopf am Roller EINMAL drücken.'
          );
        }
      }
      this.log('info', 'Pairing bestätigt – App-Key ist jetzt auf dem Roller registriert.');
      if (!pairDoneSent && this.onPairDone) this.onPairDone({ ok: true });
    } else if (pingResp.index !== 1) {
      throw new NinebotAuthError(`Unerwarteter PING-Index 0x${hex2(pingResp.index)}`);
    } else {
      this.log('info', 'Roller hat unseren App-Key bereits gespeichert (kein Pairing nötig).');
      crypto.setAppData(appKey);
      if (this.onPairDone) this.onPairDone({ ok: true });
    }

    // Best-effort finales PAIR
    try {
      const finalPair = buildPlainFrame(CMD.PAIR, 0x00, asciiToBytes(serial, 14), BOARD.BLE, this.source, 0xa5);
      await this._exchange(finalPair, { timeoutMs: 2000, retries: 0, matchIndex: false });
    } catch {
      // optional
    }

    await this._settleSessionKeyClassic(bleKey);
    if (this.onClassicAppKey) this.onClassicAppKey(appKey);
  }

  /**
   * Nach INIT/PING/PAIR: Der Roller antwortet je nach Firmware mit App-Key- oder BLE-Key-
   * Abteilung. Wir probieren beide und prüfen mit einer verschlüsselten Leseanfrage.
   */
  async _settleSessionKeyClassic(bleKey) {
    if (!this.classicAppKey) {
      this.classicAppKey = this.externalAppKey || randomAppKey();
      if (this.onClassicAppKey) this.onClassicAppKey(this.classicAppKey);
    }
    this.crypto.setAppData(this.classicAppKey);

    const probe = async () => {
      try {
        await this._exchange(buildPlainFrame(CMD.READ, 0x1a, Uint8Array.of(2), BOARD.CTRL, this.source), {
          timeoutMs: 1800,
          retries: 1,
        });
        return true;
      } catch {
        return false;
      }
    };

    if (await probe()) {
      this.log('info', 'Verschlüsselte Session funktioniert (aktueller Schlüssel).');
      return;
    }
    this.log('info', 'Session-Key abgelehnt – versuche App-Key-Derivation …');
    this.crypto.setAppData(this.classicAppKey);
    if (await probe()) {
      this.log('info', 'Verschlüsselte Session funktioniert (App-Key + BLE-Key).');
      return;
    }
    this.log('info', 'App-Key abgelehnt – versuche BLE-Key-Derivation …');
    this.crypto.setBleData(bleKey);
    if (await probe()) {
      this.log('info', 'Verschlüsselte Session funktioniert (Gerätename + BLE-Key).');
      return;
    }
    throw new NinebotAuthError(
      'Der Roller antwortet nicht auf verschlüsselte Leseanfragen. Drücke am Roller den Power-Knopf und verbinde erneut.'
    );
  }

  // ---- Encryption2 ---------------------------------------------------------

  /**
   * Probiert Encryption2 auf einem GATT-Endpunkt aus:
   *  - Schlüssel-Kandidaten (Seriennummer aus GATT 0x2A00 / manuell, Werbename …)
   *  - Generationen (Gen3 5A B5 / Gen2 5A A5) in naheliegender Reihenfolge
   *  - Board 0x04 / 0x21 × Write ohne/mit Antwort (siehe _v2Handshake)
   */
  async _connectV2(endpointKey, forceGen2 = null) {
    await this.link.useEndpoint(endpointKey);
    this.endpointKey = endpointKey;
    this.proto = 'v2';
    this.source = BOARD.PHONE;
    this.serial = '';
    this.usedAppKeyMode = false;
    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];

    const info = this.transportInfo || {};
    const generic = this._isGenericAdv(info.advertisedName || '');
    const names = this._nameCandidates('v2');
    if (names.length === 0) names.push({ name: 'Unnamed', source: 'default', label: 'Standard' });
    // Auf dem Ninebot-Custom-Service oder bei generischem Werbenamen zuerst Gen3 (5A B5),
    // auf Nordic UART bei bekanntem (nicht-generischem) Namen zuerst Gen2 (5A A5).
    // Bei einer Wiederverbindung ist die Generation bereits bekannt (forceGen2).
    const gens =
      forceGen2 === true ? [true] : forceGen2 === false ? [false] : endpointKey === 'nb' || generic ? [false, true] : [true, false];

    let lastErr = null;
    for (const cand of names) {
      for (const gen2 of gens) {
        try {
          await this._v2Handshake(cand.name, gen2);
          this.scooterName = cand.name;
          this.keySource = cand.source;
          return;
        } catch (e) {
          // Aussagekräftigsten Fehler behalten: einer, bei dem PRE_COMM bereits geklappt hat
          if (!lastErr || (e && e.preCommOk)) lastErr = e;
          this.log(
            'warn',
            `Encryption2 ${gen2 ? 'Gen2 (5A A5)' : 'Gen3 (5A B5)'} mit Schlüssel „${cand.name}“ (${cand.label}) fehlgeschlagen: ${e.message}`
          );
          if (typeof this.link.isConnected === 'function' && !this.link.isConnected()) {
            throw new NinebotAuthError('Der Roller hat die Bluetooth-Verbindung während des Handshakes getrennt.');
          }
        }
      }
    }
    throw lastErr || new NinebotAuthError('Encryption2-Handshake fehlgeschlagen');
  }

  /** Sendet PRE_COMM (0x5B) mit gesetztem Schlüssel/Modus und wartet auf die Antwort. */
  async _v2PreComm(target, sync2, writeMode, timeoutMs = 1500) {
    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];
    if (typeof this.link.setWriteMode === 'function') this.link.setWriteMode(writeMode);
    const plain = buildPlainFrame(CMD.PRE_COMM, 0x00, new Uint8Array(0), target, this.source, sync2);
    let wire;
    try {
      wire = this._encryptPlain(plain);
      await this.link.write(wire, writeMode);
    } catch (e) {
      return { resp: null, writeError: e };
    }
    const pred = (p) => p.src === target && p.dst === this.source && p.cmd === CMD.PRE_COMM;
    const resp = await this._waitPacket(pred, timeoutMs);
    return { resp, writeError: null };
  }

  async _v2Handshake(name, gen2) {
    const sync2 = gen2 ? 0xa5 : 0xb5;
    const crypto = new NbCryptoV2({ gen2, sync2 });
    this.crypto = crypto;
    crypto.resetSn();
    // Phase 1 (PRE_COMM): noch ohne SN-Modus; Gen2 nutzt FW_DATA als zweites Schlüsselmaterial
    // und als ECB-Eingabe, Gen3 Nullen (Schlüssel = Gerätename/Seriennummer).
    crypto.setKey(asciiToBytes(name, 16), gen2 ? FW_DATA : null);

    const label = `${gen2 ? 'Gen2 5A A5' : 'Gen3 5A B5'}`;

    // PRE_COMM an BLE-Board 0x04 (neu) bzw. 0x21 (klassische Nummerierung) – jeweils ohne/mit
    // Write-Antwort. Ein falscher Modus führt wie ein falscher Schlüssel zu völliger Stille.
    const targets = [BOARD.BLE_V2, BOARD.BLE];
    const modes = ['nr', 'wr'];
    let resp = null;
    let usedTarget = 0;
    let usedMode = null;
    let lastWriteErr = null;
    outer: for (const mode of modes) {
      for (const target of targets) {
        const r = await this._v2PreComm(target, sync2, mode);
        if (r.writeError) {
          lastWriteErr = r.writeError;
          continue;
        }
        if (r.resp) {
          if (r.resp.data.length < 30) {
            const err = new NinebotAuthError(`PRE_COMM-Antwort zu kurz (${r.resp.data.length} B) – falscher Schlüssel oder Encryption3`);
            err.preCommOk = true;
            throw err;
          }
          resp = r.resp;
          usedTarget = target;
          usedMode = mode;
          break outer;
        }
      }
    }
    if (!resp) {
      const err = new NinebotAuthError(
        `keine Antwort auf PRE_COMM (0x5B)${lastWriteErr ? ` – Write-Fehler: ${lastWriteErr.message}` : ''}`
      );
      err.preCommOk = false;
      throw err;
    }
    this.log(
      'info',
      `PRE_COMM ok: ${label}, Board 0x${hex2(usedTarget)}, Write ${usedMode === 'wr' ? 'mit Antwort' : 'ohne Antwort'}, Schlüssel „${name}“`
    );
    if (typeof this.link.setWriteMode === 'function') this.link.setWriteMode(usedMode);

    const auth = resp.data.slice(0, 16);
    const snBytes = resp.data.slice(16, 30);
    const serial = bytesToAscii(snBytes, 0, 14).replace(/\0/g, '').trim();
    this.serial = serial;
    this._v2AuthParam = auth;
    const hasStoredPwd = resp.index !== 0;
    this.log('info', `Roller meldet SN ${serial || '?'}, gespeichertes Pairing-Passwort: ${hasStoredPwd ? 'ja' : 'nein'}`);

    crypto.setAuthParam(auth);
    crypto.startSn();
    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];
    const reasons = [];

    if (hasStoredPwd) {
      // --- Phase 3 direkt: AUTH mit bekanntem Passwort (App-Passwort oder früher von uns gesetzt) ---
      const candidates = this._v2PasswordCandidates();
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        this.log('info', `Versuche AUTH mit ${c.label} …`);
        // Beim ersten (wahrscheinlichsten) Kandidaten nach AUTH-Timeout einmal SET_PWD mit
        // demselben Passwort nachschieben (manche Modelle, z. B. E110SE, antworten erst dann).
        const r = await this._v2Auth(usedTarget, sync2, c.pwd, snBytes, usedMode, { allowReassert: i === 0 });
        if (r.ok) {
          this._v2PasswordOk(c.pwd, serial);
          this.log('info', `Encryption2 AUTH erfolgreich (${c.label}).`);
          return;
        }
        reasons.push(`${c.label}: ${r.reason}`);
        this.log('warn', `AUTH mit ${c.label} fehlgeschlagen: ${r.reason}`);
        if (typeof this.link.isConnected === 'function' && !this.link.isConnected()) {
          throw new NinebotAuthError('Der Roller hat die Bluetooth-Verbindung während der Authentifizierung getrennt.');
        }
      }
      if (reasons.length === 0) {
        this.log(
          'warn',
          'Der Roller meldet ein gespeichertes Pairing-Passwort, aber es ist keins bekannt (z. B. von der Segway-App). ' +
            'Es wird ein neues Pairing versucht – das nimmt ein bereits gekoppelter Roller meist nicht an.'
        );
      } else {
        this.log(
          'warn',
          `Gespeichertes Pairing-Passwort wurde nicht akzeptiert (${reasons.join(' | ')}). Es wird ein neues Pairing versucht.`
        );
      }
    }

    // --- Phase 2: SET_PWD – neues Passwort setzen und (falls nötig) Power-Knopf bestätigen lassen ---
    // Bei gespeichertem Passwort ist der Roller noch an einen anderen Client (meist die Segway-App)
    // gebunden; er nimmt ein neues Passwort dann meist nicht an (Referenz: ha-ninebot protocol_v2).
    const alreadyPaired = hasStoredPwd;
    crypto.setKey(asciiToBytes(name, 16), auth);
    crypto.startSn();
    this._rxUndecryptable = 0;
    const password = this.boundToApp && this.externalAppKey ? this.externalAppKey : generatePassword(auth, Date.now());
    const pwdFrame = buildPlainFrame(CMD.SET_PWD, 0x00, password, usedTarget, this.source, sync2);
    const pred = (p) => p.src === usedTarget && p.dst === this.source && p.cmd === CMD.SET_PWD;

    const waitMs = this.pairTimeoutMs;
    const deadline = Date.now() + waitMs;
    let accepted = false;
    let promptShown = false;
    let boundReply = false;
    while (Date.now() < deadline) {
      if (typeof this.link.isConnected === 'function' && !this.link.isConnected()) {
        throw new NinebotAuthError(
          'Der Roller hat die Bluetooth-Verbindung während des Pairings getrennt. Vermutlich ist er noch mit der Segway-App gekoppelt und nimmt kein neues Pairing an.'
        );
      }
      // Kam die Bestätigung (SET_PWD mit Index 1) schon an? Dann sofort fertig.
      const doneIdx = this._rxQueue.findIndex((p) => pred(p) && p.index === 1);
      if (doneIdx >= 0) {
        this._rxQueue.splice(doneIdx, 1);
        accepted = true;
        break;
      }
      // Alte „wartet auf Bestätigung“-Antworten (Index 0) verwerfen
      this._rxQueue = this._rxQueue.filter((p) => !pred(p));
      const undecBefore = this._rxUndecryptable;
      let writeOk = true;
      try {
        await this.link.write(this._encryptPlain(pwdFrame), usedMode);
      } catch (e) {
        writeOk = false;
        this.log('warn', `SET_PWD-Write fehlgeschlagen: ${e.message}`);
      }
      let r = null;
      if (writeOk) r = await this._waitPacket(pred, 2500);
      if (r && r.index === 1) {
        accepted = true;
        break;
      }
      if (this._rxUndecryptable > undecBefore) {
        // Der Roller hat geantwortet, aber mit einem Schlüssel, den wir nicht haben:
        // Er ist noch an einen anderen Client gebunden – Warten hilft nicht.
        boundReply = true;
        break;
      }
      // Keine Antwort oder Antwort mit Index 0 („wartet auf Bestätigung“) → Power-Knopf verlangen.
      // Auch bei bereits gespeichertem Passwort einmal fragen: Manche Modelle/Firmwarestände
      // übernehmen ein neues Passwort nach Knopfdruck, andere lehnen es stillschweigend ab.
      // Der Text im Overlay weist ehrlich darauf hin.
      if (!promptShown) {
        promptShown = true;
        this.log('info', 'Roller wartet auf Pairing-Bestätigung – bitte jetzt einmal den Power-Knopf drücken.');
        if (this.onPairPrompt) {
          this.onPairPrompt({
            serial,
            timeoutMs: Math.max(1000, deadline - Date.now()),
            mode: 'v2',
            retry: alreadyPaired,
          });
        }
      } else if (r && r.index !== 0) {
        this.log('warn', `SET_PWD-Antwort mit unerwartetem Index ${r.index}`);
      }
      await sleep(200);
    }
    if (this.onPairDone) this.onPairDone({ ok: accepted });
    if (!accepted) {
      const err = new NinebotAuthError(
        alreadyPaired || boundReply
          ? `Der Roller nimmt kein neues Pairing an: Er hat bereits ein gespeichertes Pairing-Passwort, und keins der gespeicherten Passwörter passt (${reasons.join(' | ') || 'keins vorhanden'}). ` +
              'Entkoppeln in der Segway-App oder ein Werksreset löscht das Passwort meist NICHT. ' +
              `Hinterlege das vorhandene Pairing-Passwort (${serial || '<SERIAL>'}_decrypt) im Bereich „Seriennummer & Pairing-Passwort“ und verbinde erneut. ` +
              'Hinweis: Wenn der Roller schon einmal mit VenoraTuning verbunden war, wurden alle auf diesem iPhone gespeicherten Passwörter automatisch probiert – nach einer Neuinstallation ohne Keychain-Übernahme sind diese lokalen Daten aber weg.'
          : 'Pairing nicht bestätigt: Der Power-Knopf wurde nicht gedrückt oder die Zeit ist abgelaufen. ' +
              'Falls der Roller mit der Segway-App gekoppelt ist: dort entkoppeln oder das Pairing-Passwort (<SERIAL>_decrypt) eintragen.'
      );
      err.preCommOk = true;
      throw err;
    }
    this.log('info', 'SET_PWD akzeptiert – Pairing-Passwort wird gespeichert.');
    this._v2PasswordOk(password, serial);

    // --- Phase 3: AUTH mit dem neuen Sitzungspasswort ---
    const ar = await this._v2Auth(usedTarget, sync2, password, snBytes, usedMode);
    if (!ar.ok) {
      const err = new NinebotAuthError(`AUTH nach SET_PWD fehlgeschlagen: ${ar.reason}`);
      err.preCommOk = true;
      throw err;
    }
    this.log('info', 'Encryption2 AUTH erfolgreich.');
  }

  /**
   * Sendet AUTH (0x5D) mit Sitzungspasswort + SN und prüft die Antwort (Index 1 = ok).
   * allowReassert: Bei ausbleibender AUTH-Antwort SET_PWD mit demselben Passwort nachschieben
   * und AUTH einmal wiederholen (Referenz: ha-ninebot protocol_v2, E110SE-Eigenheit).
   */
  async _v2Auth(target, sync2, password, snBytes, writeMode, { allowReassert = false } = {}) {
    const crypto = this.crypto;
    crypto.resetSn();
    crypto.setKey(password, this._v2AuthParam);
    crypto.startSn();
    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];
    if (typeof this.link.setWriteMode === 'function') this.link.setWriteMode(writeMode);
    const payload = new Uint8Array(14);
    payload.set(snBytes.slice(0, 14));
    const frame = buildPlainFrame(CMD.AUTH, 0x00, payload, target, this.source, sync2);
    const pred = (p) => p.src === target && p.dst === this.source && p.cmd === CMD.AUTH;
    const sendAuth = async () => {
      try {
        await this.link.write(this._encryptPlain(frame), writeMode);
      } catch (e) {
        return { ok: false, reason: `Write-Fehler: ${e.message}` };
      }
      const ar = await this._waitPacket(pred, this.authTimeoutMs);
      if (!ar) return null;
      if (ar.index === 1) return { ok: true };
      return { ok: false, reason: `AUTH abgelehnt (index=${ar.index})` };
    };
    let res = await sendAuth();
    if (res === null && allowReassert) {
      this.log('info', 'Keine AUTH-Antwort – bestätige das Passwort per SET_PWD erneut und versuche AUTH noch einmal …');
      if (typeof this.link.isConnected === 'function' && !this.link.isConnected()) {
        return { ok: false, reason: 'Verbindung während AUTH getrennt' };
      }
      const pwdFrame = buildPlainFrame(CMD.SET_PWD, 0x00, password, target, this.source, sync2);
      const pPred = (p) => p.src === target && p.dst === this.source && p.cmd === CMD.SET_PWD;
      try {
        await this.link.write(this._encryptPlain(pwdFrame), writeMode);
        await this._waitPacket(pPred, this.reassertTimeoutMs);
      } catch (e) {
        this.log('warn', `SET_PWD (Nachtrag) fehlgeschlagen: ${e.message}`);
      }
      if (typeof this.link.isConnected === 'function' && !this.link.isConnected()) {
        return { ok: false, reason: 'Verbindung während AUTH getrennt' };
      }
      res = await sendAuth();
    }
    if (res === null) return { ok: false, reason: 'keine AUTH-Antwort (Passwort/Schlüssel falsch)' };
    return res;
  }

  // ---- Register-Zugriff (protokollunabhängig) -----------------------------

  /** Liest `len` Bytes ab Register `index` auf Board `board`. */
  async readReg(board, index, len = 2, { timeoutMs = 2200, retries = 2 } = {}) {
    if (!this.authenticated) throw new Error('Nicht verbunden');
    const plain = buildPlainFrame(CMD.READ, index, Uint8Array.of(len & 0xff), board, this.source, this._sync2());
    const resp = await this._exchange(plain, { timeoutMs, retries });
    return resp.data.slice(0, len);
  }

  /** Schreibt Bytes in ein Register. mode: 'nr' (0x03, Standard bei E2/E3) oder 'ack' (0x02). */
  async writeReg(board, index, bytes, { mode = 'nr', settleMs = 150 } = {}) {
    if (!this.authenticated) throw new Error('Nicht verbunden');
    const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (mode === 'ack') {
      const plain = buildPlainFrame(CMD.WRITE, index, payload, board, this.source, this._sync2());
      await this._exchange(plain, { timeoutMs: 2200, retries: 1 });
      if (settleMs > 0) await sleep(settleMs);
      return true;
    }
    const plain = buildPlainFrame(CMD.WRITE_NR, index, payload, board, this.source, this._sync2());
    await this._sendNoReply(plain, { settleMs });
    return true;
  }

  /**
   * Sendet ein Spezialkommando (z. B. s_cmd 0x18 = wSN, cmd 0x57 = active) ohne ACK.
   * Wird für Firmware-Varianten genutzt, die Seriennummern über andere Kommandos schreiben.
   */
  async sendSpecial(board, cmd, index, payload = new Uint8Array(0), { settleMs = 300 } = {}) {
    if (!this.authenticated) throw new Error('Nicht verbunden');
    const plain = buildPlainFrame(cmd, index, payload, board, this.source, this._sync2());
    return this._sendNoReply(plain, { settleMs });
  }

  /**
   * Schreibt ein 16-Bit-Register (Little-Endian) und liest zur Kontrolle zurück.
   * @returns {Promise<{ok:boolean, before:number|null, after:number|null, usedMode:string}>}
   */
  async writeU16Verify(board, index, value, { preferMode = 'nr' } = {}) {
    let before = null;
    try {
      before = u16le(await this.readReg(board, index, 2));
    } catch {
      before = null;
    }
    const payload = new Uint8Array([value & 0xff, (value >> 8) & 0xff]);

    const modes = preferMode === 'ack' ? ['ack', 'nr'] : ['nr', 'ack'];
    let after = null;
    let usedMode = modes[0];
    for (const mode of modes) {
      try {
        await this.writeReg(board, index, payload, { mode, settleMs: 180 });
      } catch (e) {
        this.log('warn', `Write 0x${hex2(index)} (${mode}) fehlgeschlagen: ${e.message}`);
        continue;
      }
      usedMode = mode;
      for (let t = 0; t < 2; t++) {
        try {
          after = u16le(await this.readReg(board, index, 2));
        } catch {
          after = null;
        }
        if (after === value) break;
        await sleep(160);
      }
      if (after === value) return { ok: true, before, after, usedMode };
      // Wenn der zweite Modus noch nicht probiert wurde, diesen versuchen
      if (mode === modes[modes.length - 1]) break;
      // Falls Lesen fehlschlägt (write-only Register): nicht endlos weiterprobieren
      if (after === null) break;
    }
    return { ok: after === value, before, after, usedMode };
  }

  /** Liest ein 16-Bit-Register (Little-Endian). */
  async readU16(board, index) {
    return u16le(await this.readReg(board, index, 2));
  }

  _sync2() {
    return this.proto === 'v2' ? this.crypto.sync2 : 0xa5;
  }

  getConnectionInfo() {
    return {
      proto: this.proto,
      endpoint: this.endpointKey,
      name: this.scooterName,
      serial: this.serial,
      source: this.source,
      appKeyMode: this.usedAppKeyMode,
      keySource: this.keySource,
      transport: this.transportInfo,
    };
  }

  /**
   * Wiederverbindung nach Roller-Neustart (z. B. nach Unlock). Versucht mehrfach,
   * das bereits gekoppelte Gerät über gatt.connect() zu verbinden und mit dem
   * gespeicherten App-Key erneut zu authentifizieren.
   */
  async reconnect({ attempts = 8, delayMs = 800, onProgress = null } = {}) {
    if (!this.link || typeof this.link.connect !== 'function') throw new Error('Kein Link vorhanden');
    this.authenticated = false;
    this._rxBuf = new Uint8Array(0);
    this._rxQueue = [];
    if (this.classicAppKey) this.savedAppKey = this.classicAppKey;
    const tried = [];
    for (let i = 0; i < attempts; i++) {
      if (onProgress) onProgress({ attempt: i + 1, attempts });
      if (i > 0) await sleep(delayMs);
      try {
        const info = await this.link.connect();
        this.transportInfo = info || {};
        this.link.setDataHandler((chunk) => this._handleData(chunk));
        this._rxBuf = new Uint8Array(0);
        this._rxQueue = [];
        const endpoints = (info && info.endpoints) || [];
        if (this.proto === 'classic' && endpoints.includes('classicNus')) {
          await this._connectClassic('classicNus');
        } else if (this.proto === 'v2' && this.endpointKey && endpoints.includes(this.endpointKey)) {
          await this._connectV2(this.endpointKey, this.crypto && this.crypto.gen2 ? true : false);
        } else {
          await this._connectAny();
        }
        this.connected = true;
        this.authenticated = true;
        this.log('info', `Wiederverbindung erfolgreich (Versuch ${i + 1}).`);
        return this.getConnectionInfo();
      } catch (e) {
        tried.push(e.message);
        this.log('warn', `Wiederverbindung Versuch ${i + 1}/${attempts} fehlgeschlagen: ${e.message}`);
      }
    }
    throw new NinebotTimeoutError(`Wiederverbindung fehlgeschlagen: ${tried.slice(-2).join(' | ')}`);
  }

  async disconnect() {
    this.authenticated = false;
    this.connected = false;
    if (this._waiter) {
      const w = this._waiter;
      this._waiter = null;
      if (w.timer) clearTimeout(w.timer);
      w.resolve(null);
    }
    try {
      await this.link.disconnect();
    } catch {
      // egal
    }
  }
}

/** Hilfsfunktion: parst 14-stellige ASCII-SN aus Bytes. */
export function snFromBytes(bytes) {
  return bytesToAscii(bytes, 0, Math.min(14, bytes.length)).replace(/\0/g, '').trim();
}

/** Hilfsfunktion: wandelt Hex-String (optional "0x") in Bytes; wirft bei ungültiger Eingabe. */
export function parseHexBytes(str, { allowEmpty = true } = {}) {
  const clean = String(str || '').replace(/0x/gi, '').replace(/[\s:_,-]/g, '');
  if (!clean) {
    if (allowEmpty) return new Uint8Array(0);
    throw new Error('Hex-Wert darf nicht leer sein');
  }
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error('Ungültiger Hex-Wert (gerade Anzahl Hex-Zeichen erwartet)');
  }
  return hexToBytes(clean);
}
