/**
 * VenoraTuning – Mock-Roller für E2E- und Node-Integrationstests (NUR Testcode, nie in Produktion).
 *
 * Wird im Browser (injiziert) oder in Node (per new Function mit Modul-Globals) verwendet und
 * stellt window.__VENORA_BLUETOOTH__ (Web-Bluetooth-Mock) + window.__VENORA_MOCK__ (Steuerung) bereit.
 *
 * Erwartet folgende Globals (aus js/crypto.js + js/protocol.js):
 *   hexToBytes, bytesToAscii, asciiToBytes, concatBytes, u16le,
 *   NbCryptoClassic, NbCryptoV2, FW_DATA, buildPlainFrame, parsePlainFrame
 *
 * Modi:
 *   proto: 'classic' (Default) – Nordic UART, NinebotCrypto 5A A5, INIT/PING/PAIR + Power-Knopf
 *   proto: 'v2'                – Ninebot Custom Service, Encryption2 (gen2=false → Gen3 5A B5, gen2=true → 5A A5)
 *
 * Gemeinsames Verhalten: READ/WRITE-Register, Sportmodus 0x75, Unlock 0x71 mit Neustart (nur klassisch),
 * ehrliche Readbacks, SN-Schreibpolitik ('reject' = Stock-Firmware, 'accept' = akzeptiert).
 */
function installVenoraMock(options) {
  options = options || {};
  const PC = 0x3d;
  const PHONE = 0x3e;
  const CTRL = 0x20;
  const BLE = 0x21;
  const BLE_V2 = 0x04;

  const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const NUS_WRITE = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
  const NUS_NOTIFY = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
  const NB_SERVICE = '6e400001-0000-0000-006e-696e65626f74';
  const NB_WRITE = '6e400002-0000-0000-006e-696e65626f74';
  const NB_RCTP_WRITE = '6e400003-0000-0000-006e-696e65626f74';
  const NB_NOTIFY = '6e400004-0000-0000-006e-696e65626f74';
  const GA_SERVICE = '00001800-0000-1000-8000-00805f9b34fb';
  const GA_NAME = '00002a00-0000-1000-8000-00805f9b34fb';
  const USER_CHAR = '00002a01-0000-1000-8000-00805f9b34fb';

  const PROTO = options.proto === 'v2' ? 'v2' : 'classic';
  const GEN2 = PROTO === 'v2' && options.gen2 === true;
  // Welche GATT-Services stellt der Roller bereit? 'nb' | 'nus' | 'both'
  // (E3 / E3 Pro: Encryption2 über NUS → proto 'v2', services 'nus')
  const servicesOpt =
    options.services || (PROTO === 'v2' ? 'nb' : (options.nb === true ? 'both' : 'nus'));
  const HAS_NB = servicesOpt === 'nb' || servicesOpt === 'both';
  const HAS_NUS = servicesOpt === 'nus' || servicesOpt === 'both' || PROTO === 'classic';
  const DEFAULT_GATT =
    PROTO === 'v2' ? (options.serial || '1TEB2612A00123') : (options.name || 'E3P 4821');
  // Schlüssel, mit dem der Roller-Funk tatsächlich verschlüsselt (i. d. R. die Seriennummer).
  // Unabhängig davon, ob der GATT-Name lesbar ist.
  const KEY_NAME =
    options.keyName || (options.gattName !== undefined ? options.gattName : '') || DEFAULT_GATT;

  const state = {
    proto: PROTO,
    gen2: GEN2,
    name: options.name || (PROTO === 'v2' ? 'E3P 4821' : 'E3P 4821'),
    serial: options.serial || '1TEB2612A00123',
    gattName: options.gattName !== undefined ? options.gattName : DEFAULT_GATT,
    gattReadError: Boolean(options.gattReadError),
    keyName: KEY_NAME,
    // Encryption2: nur dieses Ziel-Board antwortet (z. B. 0x21) / braucht Write mit Antwort
    v2Board: options.v2Board != null ? options.v2Board : null,
    requireWriteResponse: options.requireWriteResponse === true,
    channel: HAS_NB ? 'nb' : 'nus',
    bleKey: hexToBytes('00112233445566778899AABBCCDDEEFF'),
    paired: false,
    pairedAppKey: null,
    pendingAppKey: null,
    powerPressed: false,
    peer: null,
    crypto: new NbCryptoClassic(KEY_NAME),
    snWritePolicy: options.snWritePolicy || 'reject',
    rebootOnUnlock: options.rebootOnUnlock !== false,
    rejectWrites: Array.isArray(options.rejectWrites) ? options.rejectWrites.slice() : [],
    connected: false,
    downUntil: 0,
    regs: {
      0x1a: 0x0203,
      0x1b: 0,
      0x1c: 0,
      0x23: 0,
      0x25: 0x00ea,
      0x36: 0,
      0x3b: 4200,
      0x3e: 295,
      0x62: 150,
      0x63: 180,
      0x64: 250,
      0x67: 0x0101,
      0x68: 0x0102,
      0x6a: 60,
      0x6b: 80,
      0x6c: 200,
      0x6d: 250,
      0x6e: 180,
      0x6f: 250,
      0x75: options.mode != null ? options.mode : 1,
      0x76: 1,
      0x77: 0,
      0x7a: 1,
      0x7c: 0,
      0x7d: 0,
      0x7f: 32,
      0x94: 250,
      0x95: 1,
      0xb2: 0,
      0xb4: 78,
      0xb5: 0,
      0xb7: 123456,
      0xb9: 1234,
      0xf3: 1,
    },
    stats: {
      requestCount: 0,
      rxFrames: 0,
      txFrames: 0,
      initCount: 0,
      pingCount: 0,
      pairCount: 0,
      snAttempts: 0,
      snAccepted: 0,
      readCount: 0,
      writeCount: 0,
      unlockCount: 0,
      rebootCount: 0,
      connectCount: 0,
      badFrames: 0,
      pairConfirmVia: null,
      v2PreComm: 0,
      v2SetPwd: 0,
      v2Auth: 0,
    },
    // Encryption2-Zustand
    v2Auth: hexToBytes(options.authHex || 'A1B2C3D4E5F60718293A4B5C6D7E8F90'),
    v2Password: options.pairedPassword ? hexToBytes(options.pairedPassword) : null,
    v2Stored: Boolean(options.pairedPassword), // Gerät hält bereits ein Pairing-Passwort (z. B. von der Segway-App)
    // E110SE-Eigenheit: AUTH wird erst beantwortet, nachdem SET_PWD mit demselben Passwort gesendet wurde
    authNeedsSetPwd: options.authNeedsSetPwd === true,
    authAsserted: false,
    v2Phase: 'pre', // 'pre' → 'pwd' → 'auth' → 'ready'
    v2Crypto: new NbCryptoV2({ gen2: GEN2 }),
    v2Booted: false,
  };

  // Startwerte passend zur Seriennummer/Region setzen (DE 20, EU 25, US 32 km/h).
  applyRegionFromSerial();

  const listeners = {};
  const on = (type, fn) => {
    const l = (listeners[type] = listeners[type] || []);
    if (!l.includes(fn)) l.push(fn);
  };
  const off = (type, fn) => {
    const l = listeners[type];
    if (!l) return;
    const i = l.indexOf(fn);
    if (i >= 0) l.splice(i, 1);
  };
  const emit = (type, ev) => {
    const l = (listeners[type] || []).slice();
    for (const fn of l) fn(ev || {});
  };

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function activeNotifyChar() {
    if (state.proto === 'v2') {
      if (state.channel === 'nus' && HAS_NUS) return nusNotifyChar;
      if (HAS_NB) return nbNotifyChar;
      return nusNotifyChar;
    }
    return nusNotifyChar;
  }

  function notify(bytes) {
    const ch = activeNotifyChar();
    if (!ch || !ch._notifying || !state.connected) return;
    const copy = new Uint8Array(bytes);
    ch.value = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
    ch._emit('characteristicvaluechanged', { target: ch });
  }

  // -------------------------------------------------------------------------
  // Frames senden
  // -------------------------------------------------------------------------

  /** Klassische Antwort (Quelle = angesprochenes Board, Ziel = Client). */
  function replyClassic(pkt, rCmd, rIdx, payload) {
    if (!state.connected) return;
    const plain = buildPlainFrame(rCmd, rIdx, payload || new Uint8Array(0), pkt.src, pkt.dst, 0xa5);
    const enc = state.crypto.encrypt(plain);
    state.stats.txFrames++;
    notify(enc);
  }

  /** Encryption2-Antwort über das V2-Crypto-Objekt (gleiche Quell-/Ziel-Adressen wie Anfrage). */
  function replyV2(pkt, rCmd, rIdx, payload) {
    if (!state.connected) return;
    const frame = buildPlainFrame(rCmd, rIdx, payload || new Uint8Array(0), pkt.src, pkt.dst, state.gen2 ? 0xa5 : 0xb5);
    const enc = state.v2Crypto.encrypt(frame);
    state.stats.txFrames++;
    notify(enc);
  }

  // -------------------------------------------------------------------------
  // Register
  // -------------------------------------------------------------------------

  function applyRegionFromSerial() {
    const prefix = state.serial.slice(0, 4);
    let v = null;
    // Community-bestätigte US-Präfixe: 1TEK (E3), 1TEF (E3 Pro); alte Testpräfixe bleiben kompatibel.
    if (prefix === '1TEK' || prefix === '1TEF' || prefix === '1TEU' || prefix === '1TEA') v = 320;
    else if (prefix === '1TEB' || prefix === '1TEG') v = 250;
    else if (prefix === '1TEC' || prefix === '1TEH') v = 200;
    if (v != null) {
      state.regs[0x64] = v;
      state.regs[0x6f] = v;
      state.regs[0x6d] = v;
      state.regs[0x94] = v;
    }
  }

  function readRegister(index, len) {
    if (index === 0x10) {
      const b = asciiToBytes(state.serial, 14);
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) out[i] = b[i] || 0;
      return out;
    }
    if (index === 0xb7) {
      const v = state.regs[0xb7] >>> 0;
      return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]).slice(0, len);
    }
    const val = state.regs[index] != null ? state.regs[index] : 0;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = (val >>> (8 * i)) & 0xff;
    return out;
  }

  function applySnWrite(idx, data) {
    state.stats.snAttempts++;
    if (idx !== 0x10 || data.length !== 14) return false;
    if (state.snWritePolicy !== 'accept') return false;
    const next = bytesToAscii(data, 0, 14).trim();
    if (!/^[A-Z0-9]{14}$/.test(next)) return false;
    state.serial = next;
    state.gattName = next;
    state.keyName = next;
    applyRegionFromSerial();
    state.stats.snAccepted++;
    return true;
  }

  function handleRegisterWrite(idx, data) {
    state.stats.writeCount++;
    if (state.rejectWrites.includes(idx)) return; // Register ignoriert Schreibvorgänge (schreibgeschützt)
    if (idx === 0x70) return; // Lock – nur protokollieren
    if (idx === 0x71) {
      state.stats.unlockCount++;
      if (state.proto === 'classic' && state.rebootOnUnlock) scheduleReboot();
      return;
    }
    if (idx === 0x75) return; // Fahrmodus nur lesbar
    if (data.length >= 2) {
      state.regs[idx] = data[0] | (data[1] << 8);
    } else if (data.length === 1) {
      state.regs[idx] = data[0];
    }
  }

  function handleRegisterCommand(cmd, idx, data, src, dst) {
    const pkt = { src, dst };
    if (cmd === 0x01) {
      state.stats.readCount++;
      const len = data[0] || 0;
      const payload = readRegister(idx, len);
      if (state.proto === 'v2') replyV2(pkt, 0x04, idx, payload);
      else replyClassic(pkt, 0x04, idx, payload);
      return;
    }
    if (cmd === 0x02) {
      if (idx === 0x10) {
        if (applySnWrite(idx, data)) {
          if (state.proto === 'v2') replyV2(pkt, 0x05, idx, new Uint8Array(0));
          else replyClassic(pkt, 0x05, idx, new Uint8Array(0));
        }
        return;
      }
      handleRegisterWrite(idx, data);
      if (state.proto === 'v2') replyV2(pkt, 0x05, idx, new Uint8Array(0));
      else replyClassic(pkt, 0x05, idx, new Uint8Array(0));
      return;
    }
    if (cmd === 0x03) {
      if (idx === 0x10) {
        applySnWrite(idx, data);
        return;
      }
      handleRegisterWrite(idx, data);
      return;
    }
    if (cmd === 0x18) {
      // wSN-Spezialkommando (VCU/ESC) – kein ACK
      applySnWrite(idx, data);
    }
  }

  // -------------------------------------------------------------------------
  // Klassischer Handshake (Nordic UART)
  // -------------------------------------------------------------------------

  function scheduleReboot() {
    setTimeout(() => {
      if (!state.connected) return;
      state.connected = false;
      device.gatt.connected = false;
      state.downUntil = Date.now() + (options.rebootMs != null ? options.rebootMs : 2600);
      state.stats.rebootCount++;
      // Neuer Boot: Krypto-Zustand zurücksetzen (BLE-Key + Pairing bleiben erhalten)
      state.crypto = new NbCryptoClassic(state.keyName);
      state.pendingAppKey = null;
      state.powerPressed = false;
      emit('gattserverdisconnected', { target: device });
    }, 180);
  }

  function confirmPairing() {
    if (!state.pendingAppKey) return false;
    const appKey = state.pendingAppKey;
    const peer = state.peer;
    const plain = buildPlainFrame(0x5d, 1, new Uint8Array(0), peer.src, peer.dst, 0xa5);
    const enc = state.crypto.encrypt(plain); // noch mit BLE-Key-Derivation
    state.stats.txFrames++;
    notify(enc);
    state.pendingAppKey = null;
    state.powerPressed = false;
    state.paired = true;
    state.pairedAppKey = appKey;
    state.stats.pairConfirmVia = 'button';
    state.crypto.setAppData(appKey);
    return true;
  }

  function handleClassicWrite(wire, pkt, dec) {
    const cmd = pkt.cmd;
    const idx = pkt.index;
    const data = pkt.data;

    if (cmd === 0x5b) {
      // INIT
      state.stats.initCount++;
      state.pendingAppKey = null;
      state.powerPressed = false;
      state.crypto = new NbCryptoClassic(state.keyName);
      const payload = concatBytes(state.bleKey, asciiToBytes(state.serial, 14));
      const plain = buildPlainFrame(0x5b, 0, payload, pkt.src, pkt.dst, 0xa5);
      const enc = state.crypto.encrypt(plain);
      state.stats.txFrames++;
      notify(enc);
      state.crypto.setBleData(state.bleKey);
      state.stats.rxFrames--; // INIT zählt nicht als normaler Datenframe
      return;
    }

    if (cmd === 0x5c) {
      // PING mit App-Key
      state.stats.pingCount++;
      const candidate = data.slice(0, 16);
      if (state.paired && state.pairedAppKey && bytesEqual(candidate, state.pairedAppKey)) {
        replyClassic(pkt, 0x5c, 1, new Uint8Array(0));
        state.crypto.setAppData(state.pairedAppKey);
      } else {
        state.pendingAppKey = candidate;
        state.powerPressed = false;
        state.peer = { src: pkt.src, dst: pkt.dst };
        replyClassic(pkt, 0x5c, 0, new Uint8Array(0));
      }
      return;
    }

    if (cmd === 0x5d) {
      // PAIR
      state.stats.pairCount++;
      state.peer = { src: pkt.src, dst: pkt.dst };
      if (state.pendingAppKey) {
        if (state.powerPressed) confirmPairing();
        // sonst: warten auf Power-Knopf
      } else if (state.paired && state.pairedAppKey) {
        replyClassic(pkt, 0x5d, 1, new Uint8Array(0));
      }
      return;
    }

    handleRegisterCommand(cmd, idx, data, pkt.src, pkt.dst);
  }

  // -------------------------------------------------------------------------
  // Encryption2-Handshake (Ninebot Custom Service)
  // -------------------------------------------------------------------------

  function v2ResetForPreComm() {
    state.v2Phase = 'pre';
    state.v2Crypto = new NbCryptoV2({ gen2: GEN2 });
    state.v2Crypto.resetSn();
    state.v2Crypto.setKey(asciiToBytes(state.keyName, 16), state.gen2 ? FW_DATA : null);
  }

  function handleV2Write(wire, pkt, dec) {
    const cmd = pkt.cmd;
    const idx = pkt.index;
    const data = pkt.data;
    const sync2 = state.gen2 ? 0xa5 : 0xb5;
    const p = { src: pkt.src, dst: pkt.dst };

    if (cmd === 0x5b && state.v2Phase === 'pre') {
      // PRE_COMM → auth (16) + SN (14), non-SN, noch mit (gattName, FW_DATA/None)
      state.stats.v2PreComm++;
      const payload = concatBytes(state.v2Auth, asciiToBytes(state.serial, 14));
      const plain = buildPlainFrame(0x5b, state.v2Stored ? 1 : 0, payload, pkt.src, pkt.dst, sync2);
      const enc = state.v2Crypto.encrypt(plain);
      state.stats.txFrames++;
      notify(enc);
      state.v2Crypto.setAuthParam(state.v2Auth);
      state.v2Crypto.startSn();
      // Gespeichertes Passwort vorhanden → AUTH direkt (Session-Key = Passwort + auth);
      // sonst neues Passwort setzen (SET_PWD mit Schlüssel (Name, auth)).
      if (state.v2Stored && state.v2Password) {
        state.v2Crypto.setKey(state.v2Password, state.v2Auth);
        state.v2Phase = 'auth';
        state.authAsserted = false;
      } else {
        state.v2Crypto.setKey(asciiToBytes(state.keyName, 16), state.v2Auth);
        state.v2Phase = 'pwd';
      }
      return;
    }

    if (cmd === 0x5c && (state.v2Phase === 'pwd' || state.v2Phase === 'auth')) {
      // SET_PWD
      state.stats.v2SetPwd++;
      const pwd = new Uint8Array(data.slice(0, 16));
      if (state.v2Phase === 'auth') {
        // Phase 'auth' = Gerät hält bereits ein gespeichertes Passwort.
        // Nur eine erneute Bestätigung DESSELBEN Passworts (mit Schlüssel Passwort+auth)
        // wird beantwortet; ein neues Passwort (mit Schlüssel Name+auth) kann das Gerät
        // gar nicht entschlüsseln → bleibt still (wie echte, an die App gebundene Hardware).
        if (state.v2Password && bytesEqual(pwd, state.v2Password)) {
          state.authAsserted = true;
          replyV2(p, 0x5c, 1, new Uint8Array(0));
        }
        return;
      }
      // Phase 'pwd' = frisches Pairing
      state.v2Stored = false;
      if (!state.v2Password) {
        state.v2Password = pwd;
        state.powerPressed = false;
        replyV2(p, 0x5c, 0, new Uint8Array(0));
      } else if (bytesEqual(pwd, state.v2Password) && !state.powerPressed) {
        // erneuter SET_PWD während des Wartens → weiterhin idx 0
        replyV2(p, 0x5c, 0, new Uint8Array(0));
      }
      return;
    }

    if (cmd === 0x5d && state.v2Phase === 'auth') {
      // AUTH mit SN → prüfen, dann idx 1
      state.stats.v2Auth++;
      if (state.authNeedsSetPwd && !state.authAsserted) return; // AUTH wird ignoriert
      const sn = bytesToAscii(data, 0, Math.min(14, data.length)).trim();
      if (sn === state.serial) {
        replyV2(p, 0x5d, 1, new Uint8Array(0));
        state.v2Phase = 'ready';
        state.v2Stored = true;
      } else {
        replyV2(p, 0x5d, 0, new Uint8Array(0));
      }
      return;
    }

    if (state.v2Phase !== 'ready') return;
    handleRegisterCommand(cmd, idx, data, pkt.src, pkt.dst);
  }

  function confirmV2Button() {
    if (state.proto !== 'v2' || state.v2Phase !== 'pwd' || !state.v2Password) return false;
    const p = state.v2Peer || { src: PHONE, dst: BLE_V2 };
    replyV2(p, 0x5c, 1, new Uint8Array(0));
    state.v2Crypto.setKey(state.v2Password, state.v2Auth);
    state.v2Phase = 'auth';
    state.v2Stored = true;
    state.stats.pairConfirmVia = 'button-v2';
    return true;
  }

  // -------------------------------------------------------------------------
  // Eingehende GATT-Writes
  // -------------------------------------------------------------------------

  function handleWrite(u8, channel, via) {
    if (!state.connected) return;
    if (channel) state.channel = channel;
    const wire = new Uint8Array(u8);
    state.stats.rxFrames++;
    // Echo wie ein reales UART-Gerät (der Client filtert eigene Frames über die Quelladresse)
    notify(wire);

    if (state.proto === 'v2') {
      // Manche Firmware nimmt Frames nur per Write MIT Antwort an
      if (state.requireWriteResponse && via !== 'wr') {
        state.stats.badFrames++;
        return;
      }
      let r = state.v2Crypto.decrypt(wire);
      let pkt = r && r.rc === 0 ? parsePlainFrame(r.plain) : null;
      // Neue Sitzung: PRE_COMM kommt immer mit dem Initial-Key (auch nach einem Reconnect)
      if ((!pkt || pkt.cmd === 0x5b) && state.v2Phase !== 'pre') {
        const fresh = new NbCryptoV2({ gen2: GEN2 });
        fresh.resetSn();
        fresh.setKey(asciiToBytes(state.keyName, 16), GEN2 ? FW_DATA : null);
        const r2 = fresh.decrypt(wire);
        const p2 = r2 && r2.rc === 0 ? parsePlainFrame(r2.plain) : null;
        if (p2 && p2.cmd === 0x5b) {
          state.v2Crypto = fresh;
          state.v2Phase = 'pre';
          r = r2;
          pkt = p2;
        }
      }
      if (!pkt) {
        state.stats.badFrames++;
        return;
      }
      if (pkt.src !== PHONE) return;
      // Handshake-Kommandos an falsches Ziel-Board → der Roller bleibt still.
      // (Registerzugriffe nach erfolgreichem Handshake gehen z. B. an Board 0x20 / MCU.)
      const isHandshake = pkt.cmd === 0x5b || pkt.cmd === 0x5c || pkt.cmd === 0x5d;
      if (isHandshake && state.v2Board != null && pkt.dst !== state.v2Board) {
        state.stats.badFrames++;
        return;
      }
      if (isHandshake) state.v2Peer = { src: pkt.src, dst: pkt.dst };
      handleV2Write(wire, pkt, r);
      return;
    }

    let dec = null;
    try {
      dec = state.crypto.decrypt(wire);
    } catch {
      dec = null;
    }
    if (!dec || dec.validMac === false) {
      state.stats.badFrames++;
      return;
    }
    const pkt = parsePlainFrame(dec.plain);
    if (!pkt || (pkt.src !== PC && pkt.src !== PHONE)) return;
    handleClassicWrite(wire, pkt, dec);
  }

  // -------------------------------------------------------------------------
  // GATT-Objekte
  // -------------------------------------------------------------------------

  class MockChar {
    constructor(uuid, props) {
      this.uuid = uuid;
      this.properties = props || {};
      this.value = null;
      this._listeners = {};
      this._notifying = false;
    }
    addEventListener(type, fn) {
      const l = (this._listeners[type] = this._listeners[type] || []);
      if (!l.includes(fn)) l.push(fn);
    }
    removeEventListener(type, fn) {
      const l = this._listeners[type];
      if (!l) return;
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
    }
    _emit(type, ev) {
      const l = (this._listeners[type] || []).slice();
      for (const fn of l) fn(ev);
    }
    async startNotifications() {
      this._notifying = true;
      return this;
    }
    async stopNotifications() {
      this._notifying = false;
      return this;
    }
    // Antworten kommen wie bei realer Hardware asynchron (Timer), nicht als Microtask –
    // sonst würden Warteschleifen den Event-Loop blockieren (z. B. Power-Knopf-Timer).
    async writeValueWithoutResponse(u8) {
      const copy = new Uint8Array(u8);
      const lat = options.writeLatencyMs != null ? options.writeLatencyMs : 3;
      setTimeout(() => (this._onWrite ? this._onWrite(copy, 'nr') : handleWrite(copy)), lat);
    }
    async writeValueWithResponse(u8) {
      const copy = new Uint8Array(u8);
      const lat = options.writeLatencyMs != null ? options.writeLatencyMs : 3;
      setTimeout(() => (this._onWrite ? this._onWrite(copy, 'wr') : handleWrite(copy)), lat);
    }
  }

  const nusWriteChar = new MockChar(NUS_WRITE, { write: true, writeWithoutResponse: true });
  nusWriteChar._onWrite = (copy, via) => handleWrite(copy, 'nus', via);
  const nusNotifyChar = new MockChar(NUS_NOTIFY, { notify: true });
  const nbWriteChar = new MockChar(NB_WRITE, { write: true, writeWithoutResponse: true });
  nbWriteChar._onWrite = (copy, via) => handleWrite(copy, 'nb', via);
  const nbRctpChar = new MockChar(NB_RCTP_WRITE, { write: true });
  nbRctpChar._onWrite = (copy, via) => handleWrite(copy, 'nb', via);
  const nbNotifyChar = new MockChar(NB_NOTIFY, { notify: true });

  const gaNameChar = {
    uuid: GA_NAME,
    properties: { read: true },
    async readValue() {
      if (state.gattReadError) throw new Error('GATT read failed (0x2A00)');
      return new TextEncoder().encode(state.gattName);
    },
  };
  const gaUserChar = {
    uuid: USER_CHAR,
    properties: { read: true },
    async readValue() {
      return new Uint8Array([0x01, 0x00]);
    },
  };

  function makeService(uuid, chars) {
    const map = new Map(chars.map((c) => [String(c.uuid).toLowerCase(), c]));
    return {
      uuid,
      async getCharacteristic(cuuid) {
        const c = map.get(String(cuuid).toLowerCase());
        if (!c) throw new Error(`Characteristic ${cuuid} not found`);
        return c;
      },
      async getCharacteristics() {
        return chars.slice();
      },
    };
  }

  const nusService = makeService(NUS_SERVICE, [nusWriteChar, nusNotifyChar]);
  const nbService = makeService(NB_SERVICE, [nbWriteChar, nbRctpChar, nbNotifyChar]);
  const gaService = makeService(GA_SERVICE, [gaNameChar, gaUserChar]);

  const primaryServices = [];
  if (HAS_NB) primaryServices.push(nbService);
  if (HAS_NUS) primaryServices.push(nusService);
  primaryServices.push(gaService);

  const server = {
    async getPrimaryServices() {
      return primaryServices.slice();
    },
    async getPrimaryService(uuid) {
      const u = String(uuid).toLowerCase();
      for (const s of primaryServices) if (s.uuid === u) return s;
      throw new Error(`Service ${uuid} not found`);
    },
  };

  const device = {
    id: 'VENORA-MOCK-E3' + (PROTO === 'v2' ? (GEN2 ? '-V2G2' : '-V2G3') : ''),
    name: state.name,
    addEventListener: on,
    removeEventListener: off,
    async watchAdvertisements() {},
    gatt: {
      connected: false,
      async connect() {
        if (Date.now() < state.downUntil) {
          const err = new Error('Bluetooth-Gerät nicht erreichbar (Neustart läuft noch)');
          err.name = 'NetworkError';
          throw err;
        }
        state.connected = true;
        device.gatt.connected = true;
        state.stats.connectCount++;
        // Klassisch: jede neue Verbindung beginnt mit frischem Krypto-Zustand (Name + FW_DATA);
        // Pairing/App-Key bleiben gespeichert, INIT liefert BLE-Key + SN.
        if (state.proto === 'classic') {
          state.crypto = new NbCryptoClassic(state.keyName);
        } else if (state.v2Phase !== 'ready') {
          v2ResetForPreComm();
        }
        return server;
      },
      disconnect() {
        const was = state.connected;
        state.connected = false;
        device.gatt.connected = false;
        if (was) emit('gattserverdisconnected', { target: device });
      },
    },
  };

  const bluetooth = {
    async requestDevice(opts) {
      state.stats.requestCount++;
      state.lastRequestOptions = opts || null;
      state.downUntil = 0;
      return device;
    },
    async getDevices() {
      return [device];
    },
  };

  window.__VENORA_BLUETOOTH__ = bluetooth;

  // -------------------------------------------------------------------------
  // Test-Steuerung
  // -------------------------------------------------------------------------

  const api = {
    device,
    pressPowerButton() {
      state.powerPressed = true;
      if (state.proto === 'v2') return confirmV2Button();
      if (state.pendingAppKey && state.peer) return confirmPairing();
      return false;
    },
    pressSportMode() {
      state.regs[0x75] = 2;
    },
    setMode(m) {
      state.regs[0x75] = m;
    },
    setSnWritePolicy(p) {
      state.snWritePolicy = p;
    },
    /** Simuliert einen Roller-Reset: Pairing vergessen, BLE-Key/Seriennummer bleiben. */
    setPaired(v) {
      state.paired = Boolean(v);
      if (!state.paired) state.pairedAppKey = null;
      state.pendingAppKey = null;
      state.powerPressed = false;
      state.stats.pairConfirmVia = null;
    },
    setRebootOnUnlock(v) {
      state.rebootOnUnlock = Boolean(v);
    },
    setRejectWrites(list) {
      state.rejectWrites = Array.isArray(list) ? list.slice() : [];
    },
    setGattReadError(v) {
      state.gattReadError = Boolean(v);
    },
    setGattName(v) {
      state.gattName = String(v || '');
    },
    snapshot() {
      return {
        proto: state.proto,
        gen2: state.gen2,
        name: state.name,
        serial: state.serial,
        gattName: state.gattName,
        gattReadError: state.gattReadError,
        keyName: state.keyName,
        services: servicesOpt,
        channel: state.channel,
        paired: state.paired,
        pairedAppKeyHex: state.pairedAppKey
          ? Array.from(state.pairedAppKey, (b) => b.toString(16).padStart(2, '0')).join('')
          : null,
        connected: state.connected,
        snWritePolicy: state.snWritePolicy,
        v2Phase: state.v2Phase,
        v2Stored: state.v2Stored,
        v2PasswordHex: state.v2Password
          ? Array.from(state.v2Password, (b) => b.toString(16).padStart(2, '0')).join('')
          : null,
        regs: Object.assign({}, state.regs),
        stats: Object.assign({}, state.stats),
      };
    },
  };
  window.__VENORA_MOCK__ = api;
}
