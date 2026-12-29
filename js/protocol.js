/**
 * VenoraTuning – Ninebot / Segway BLE Protokoll & Verschlüsselung
 *
 * 1. Klassisches NinebotCrypto ("Miauth", 5A A5) über Nordic UART – E3 / E3 Pro / E2 (Pro).
 *    Exakte 1:1-Portierung von ScooterHackings NinebotCrypto (nbcrypto.py) und transport.py.
 * 2. Encryption2 (5A A5 Gen2 / 5A B5 Gen3 mit AES-CTR + CBC-MAC).
 *    Exakte 1:1-Portierung der gegen libnbcrypto.so verifizierten Referenz.
 */

import {
  Aes128,
  calcSha1Key,
  deriveKeyPadded,
  concatBytes,
  pad16,
  xorBytes,
  writeU16be,
  utf8ToBytes,
  asciiToBytes,
  bytesToAscii,
  bytesToHex,
  randomBytes,
  sha256Bytes,
} from './crypto.js';

// ---------------------------------------------------------------------------
// GATT UUIDs
// ---------------------------------------------------------------------------

export const UUIDS = {
  NUS_SERVICE: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  NUS_WRITE: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
  NUS_NOTIFY: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',

  NB_SERVICE: '6e400001-0000-0000-006e-696e65626f74',
  NB_WRITE: '6e400002-0000-0000-006e-696e65626f74',
  NB_RCTP_WRITE: '6e400003-0000-0000-006e-696e65626f74',
  NB_NOTIFY: '6e400004-0000-0000-006e-696e65626f74',

  DEVICE_NAME: '00002a00-0000-1000-8000-00805f9b34fb',
};

export const OPTIONAL_SERVICES = [
  UUIDS.NUS_SERVICE,
  UUIDS.NB_SERVICE,
  '00001800-0000-1000-8000-00805f9b34fb',
  '0000180a-0000-1000-8000-00805f9b34fb',
  '0000180f-0000-1000-8000-00805f9b34fb',
];

// ---------------------------------------------------------------------------
// Boards & Kommandos (E3 / E3 Pro: Hardware-ID 261 → mcu 32=0x20, ble 33=0x21, bms 7)
// ---------------------------------------------------------------------------

export const BOARD = {
  CTRL: 0x20, // MCU / ESC
  BLE: 0x21, // BLE-Modul
  BMS: 0x07, // E3 BMS1 aus App-Board-Config
  BMS2: 0x06, // E3 BMS2
  BMS_CLASSIC: 0x22, // klassisches BMS-Target (Fallback)
  VCU: 0x16, // VCU (neuere Plattformen)
  MCU_ALT: 0x02, // alternativer MCU auf VCU-Plattformen
  BLE_V2: 0x04, // BLE-Board-Adresse im Encryption2-Handshake
  DIS: 0x01,
  PC: 0x3d, // Quelladresse Tuning-Tool (PC-Modus)
  PHONE: 0x3e, // Quelladresse offizielle App / Phone-Modus
};

export const CMD = {
  READ: 0x01,
  WRITE: 0x02, // Write mit ACK (Antwort 0x05)
  WRITE_NR: 0x03, // Write ohne ACK (offizieller App-Weg auf E2/E3)
  READ_ACK: 0x04,
  WRITE_ACK: 0x05,
  INIT: 0x5b, // Classic Phase 1 / Enc2 PRE_COMM
  PING: 0x5c, // Classic Phase 2 / Enc2 SET_PWD
  PAIR: 0x5d, // Classic Phase 3 / Enc2 AUTH
  PRE_COMM: 0x5b,
  SET_PWD: 0x5c,
  AUTH: 0x5d,
};

export const SPECIAL_CMD = {
  ACTIVE: 0x57, // Aktivierung (idx 0)
  WSN: 0x18, // Seriennummer schreiben (s_cmd 24, idx 0x10, 14 ASCII Bytes)
  UNLOCK_V2: 0x63, // Vehicle unlock Kommando (Encryption2/VCU)
};

export const FW_DATA = new Uint8Array([
  0x97, 0xcf, 0xb8, 0x02, 0x84, 0x41, 0x43, 0xde, 0x56, 0x00, 0x2b, 0x3b, 0x34, 0x78, 0x0a, 0x5d,
]);

// ---------------------------------------------------------------------------
// Verifizierte E3 / E3 Pro Registerkarte (aus App-Scan-Konfig HW-ID 261)
// ---------------------------------------------------------------------------

export const E3_REGS = {
  sn: { board: BOARD.CTRL, index: 0x10, len: 14, type: 'ascii', label: 'Seriennummer' },
  errorCode: { board: BOARD.CTRL, index: 0x1b, len: 2, type: 'u16', label: 'Fehlercode' },
  warnCode: { board: BOARD.CTRL, index: 0x1c, len: 2, type: 'u16', label: 'Warnung' },
  boolState: { board: BOARD.CTRL, index: 0xb2, len: 2, type: 'u16', label: 'Status-Flags (0xB2)' },
  showBool: { board: BOARD.CTRL, index: 0x23, len: 2, type: 'u16', label: 'Anzeige-Flags' },
  funBool: { board: BOARD.CTRL, index: 0x7d, len: 2, type: 'u16', label: 'Funktions-Flags (0x7D)' },
  maintainCode: { board: BOARD.CTRL, index: 0x36, len: 2, type: 'u16', label: 'Wartungscode' },

  lock: { board: BOARD.CTRL, index: 0x70, len: 1, type: 'raw', label: 'Lock (0x70)', ops: 'writeNR' },
  unlock: { board: BOARD.CTRL, index: 0x71, len: 1, type: 'raw', label: 'Unlock (0x71)', ops: 'writeNR' },

  gearMode: { board: BOARD.CTRL, index: 0x75, len: 2, type: 'u16', label: 'Fahrmodus (0x75)' },
  pedestrianMode: { board: BOARD.CTRL, index: 0x77, len: 2, type: 'u16', label: 'Walk-Modus (0x77)' },
  decMode: { board: BOARD.CTRL, index: 0x76, len: 2, type: 'u16', label: 'Rekuperation / KERS' },
  cruice: { board: BOARD.CTRL, index: 0x7c, len: 2, type: 'u16', label: 'Tempomat' },
  lightMode: { board: BOARD.CTRL, index: 0x7a, len: 2, type: 'u16', label: 'Lichtmodus (0x7A)' },
  tcs: { board: BOARD.CTRL, index: 0xf3, len: 2, type: 'u16', label: 'Traktionskontrolle TCS' },

  // Geschwindigkeit / Gear-Limits (Einheit wird automatisch erkannt: ganze km/h oder ×10)
  eGear: { board: BOARD.CTRL, index: 0x62, len: 2, type: 'u16', label: 'E-Gang Limit (0x62)' },
  dGear: { board: BOARD.CTRL, index: 0x63, len: 2, type: 'u16', label: 'D-Gang Limit (0x63)' },
  sGear: { board: BOARD.CTRL, index: 0x64, len: 2, type: 'u16', label: 'S-Gang Limit (0x64)' },
  gearEDMin: { board: BOARD.CTRL, index: 0x6a, len: 2, type: 'u16', label: 'Gear ED Min (0x6A)' },
  gearEDMax: { board: BOARD.CTRL, index: 0x6c, len: 2, type: 'u16', label: 'Gear ED Max (0x6C)' },
  gearSRMin: { board: BOARD.CTRL, index: 0x6b, len: 2, type: 'u16', label: 'Gear SR Min (0x6B)' },
  gearSRMax: { board: BOARD.CTRL, index: 0x6d, len: 2, type: 'u16', label: 'Gear SR Max (0x6D)' },
  gearED: { board: BOARD.CTRL, index: 0x6e, len: 2, type: 'u16', label: 'GearED (0x6E)' },
  gearSR: { board: BOARD.CTRL, index: 0x6f, len: 2, type: 'u16', label: 'GearSR (0x6F)' },
  maxSpeed94: { board: BOARD.CTRL, index: 0x94, len: 2, type: 'u16', label: 'MaxSpeed (0x94)' },
  startSpeed: { board: BOARD.CTRL, index: 0x7f, len: 2, type: 'u16', label: 'Startspeed (0x7F)' },

  // Gear-Modelle (Beschleunigungskurven / Modusprofile)
  eGearModel: { board: BOARD.CTRL, index: 0x8a, len: 2, type: 'u16', label: 'E-Gear-Modell (0x8A)' },
  dGearModel: { board: BOARD.CTRL, index: 0x8b, len: 2, type: 'u16', label: 'D-Gear-Modell (0x8B)' },
  sGearModel: { board: BOARD.CTRL, index: 0x8c, len: 2, type: 'u16', label: 'S-Gear-Modell (0x8C)' },

  // Telemetrie
  battery: { board: BOARD.CTRL, index: 0xb4, len: 2, type: 'u16', label: 'Akkustand MCU (%)' },
  speed: { board: BOARD.CTRL, index: 0xb5, len: 2, type: 'u16', scale: 0.1, unit: 'km/h', label: 'Geschwindigkeit' },
  leftMileage: { board: BOARD.CTRL, index: 0x25, len: 2, type: 'u16', scale: 0.1, unit: 'km', label: 'Restreichweite' },
  mileage: { board: BOARD.CTRL, index: 0xb7, len: 4, type: 'u32', scale: 0.01, unit: 'km', label: 'Kilometerstand' },
  singleMileage: { board: BOARD.CTRL, index: 0xb9, len: 2, type: 'u16', scale: 0.01, unit: 'km', label: 'Tages-km' },
  runningTime: { board: BOARD.CTRL, index: 0x3b, len: 2, type: 'u16', label: 'Laufzeit (s)' },
  bodyTemp: { board: BOARD.CTRL, index: 0x3e, len: 2, type: 'i16', scale: 0.1, unit: '°C', label: 'Temperatur' },
  encFlag: { board: BOARD.CTRL, index: 0x95, len: 2, type: 'u16', label: 'Encryption-Flag' },

  fwCtrl: { board: BOARD.CTRL, index: 0x1a, len: 2, type: 'ver', label: 'ESC-Firmware' },
  fwBms: { board: BOARD.CTRL, index: 0x67, len: 2, type: 'ver', label: 'BMS-Firmware' },
  fwBle: { board: BOARD.CTRL, index: 0x68, len: 2, type: 'ver', label: 'BLE-Firmware' },

  // BLE-Modul (0x21)
  bleLock: { board: BOARD.BLE, index: 0x1c, len: 2, type: 'u16', label: 'BLE-Lock (0x1C)' },
  bleAcc: { board: BOARD.BLE, index: 0x4d, len: 2, type: 'u16', label: 'ACC-Status' },

  // BMS (0x07 lt. E3-Board-Map, Fallback klassisch 0x22)
  bmsSoc: { board: BOARD.BMS, fallbackBoards: [BOARD.BMS_CLASSIC], index: 0x8f, len: 2, type: 'u16', label: 'BMS Ladung (%)' },
  bmsVoltage: { board: BOARD.BMS, fallbackBoards: [BOARD.BMS_CLASSIC], index: 0x8c, len: 4, type: 'u32', scale: 0.01, unit: 'V', label: 'BMS Spannung' },
  bmsCurrent: { board: BOARD.BMS, fallbackBoards: [BOARD.BMS_CLASSIC], index: 0x8d, len: 2, type: 'i16', scale: 0.01, unit: 'A', label: 'BMS Strom' },
};

export const MODE_TABLE_E2 = { 0: 'Walk (W)', 1: 'Drive (D)', 2: 'Sport (S)', 3: 'Eco (E)' };

export function decodeRideMode(val) {
  const v = val & 0xff;
  const label = MODE_TABLE_E2[v] || `Unbekannt (${val})`;
  const short = v === 2 ? 'S' : v === 1 ? 'D' : v === 3 ? 'E' : v === 0 ? 'W' : '?';
  return { value: val, label, short, isSport: v === 2 };
}

// ---------------------------------------------------------------------------
// Klartext-Frames
// ---------------------------------------------------------------------------

export function buildPlainFrame(cmd, index, payload = new Uint8Array(0), target = BOARD.CTRL, source = BOARD.PC, sync2 = 0xa5) {
  const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const out = new Uint8Array(7 + body.length);
  out[0] = 0x5a;
  out[1] = sync2;
  out[2] = body.length & 0xff;
  out[3] = source & 0xff;
  out[4] = target & 0xff;
  out[5] = cmd & 0xff;
  out[6] = index & 0xff;
  out.set(body, 7);
  return out;
}

export function parsePlainFrame(buf) {
  if (!buf || buf.length < 7) return null;
  if (buf[0] !== 0x5a || (buf[1] !== 0xa5 && buf[1] !== 0xb5)) return null;
  const len = buf[2];
  if (buf.length < 7 + len) return null;
  return {
    sync2: buf[1],
    len,
    src: buf[3],
    dst: buf[4],
    cmd: buf[5],
    index: buf[6],
    data: buf.slice(7, 7 + len),
  };
}

// ---------------------------------------------------------------------------
// 1. Klassisches NinebotCrypto – exakte 1:1-Portierung von _miauth/nbcrypto.py
// ---------------------------------------------------------------------------

function crc16Pair(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  const n = (~sum) & 0xffff;
  return [n & 0xff, (n >> 8) & 0xff];
}

export class NbCryptoClassic {
  constructor(name) {
    this.nameBytes = typeof name === 'string' ? utf8ToBytes(name) : new Uint8Array(name || 0);
    this.bleData = null;
    this.appData = null;
    this.it = 0;
    this._setShaKey(calcSha1Key(this.nameBytes, FW_DATA));
  }

  _setShaKey(key16) {
    this.sha1Key = key16;
    this._aes = new Aes128(key16);
  }

  setName(name) {
    this.nameBytes = typeof name === 'string' ? utf8ToBytes(name) : new Uint8Array(name);
    this.bleData = null;
    this.appData = null;
    this.it = 0;
    this._setShaKey(calcSha1Key(this.nameBytes, FW_DATA));
  }

  setBleData(bleData) {
    this.bleData = new Uint8Array(bleData);
    this._setShaKey(calcSha1Key(this.nameBytes, this.bleData));
  }

  setAppData(appData) {
    this.appData = new Uint8Array(appData);
    this._setShaKey(calcSha1Key(this.appData, this.bleData || new Uint8Array(16)));
  }

  /** gen_aes_data(): 16 Bytes [1, it(BE32), ble_data[0..7], 0, 0, 0] */
  _genAesData() {
    const d = new Uint8Array(16);
    d[0] = 1;
    d[1] = (this.it >>> 24) & 0xff;
    d[2] = (this.it >>> 16) & 0xff;
    d[3] = (this.it >>> 8) & 0xff;
    d[4] = this.it & 0xff;
    const bd = this.bleData || new Uint8Array(16);
    for (let i = 0; i < 8; i++) d[5 + i] = bd[i];
    return d;
  }

  /** crypto_next(inp_data, sha1_key, aes_data) */
  _cryptoNext(inpData, aesData = null) {
    const result = new Uint8Array(inpData.length);
    const localAes = aesData ? new Uint8Array(aesData) : null;
    let offset = 0;
    while (offset < inpData.length) {
      const tmpLen = Math.min(16, inpData.length - offset);
      let aesKey;
      if (localAes === null) {
        aesKey = this._aes.encryptBlock(FW_DATA);
      } else {
        localAes[15] = (localAes[15] + 1) & 0xff;
        aesKey = this._aes.encryptBlock(localAes);
      }
      for (let i = 0; i < tmpLen; i++) {
        result[offset + i] = inpData[offset + i] ^ aesKey[i];
      }
      offset += tmpLen;
    }
    return result;
  }

  /**
   * crc_next(data, sha1_key, aesDataB0) – data ist der GESAMTE Klartext-Frame (ab 0x5A),
   * aesDataB0 ist die 16-Byte Vorlage mit aesData[0]=0x59 und aesData[15]=pl_len.
   * Rückgabe: 4 Bytes (tag).
   */
  _crcNext(data, aesDataIn) {
    const aesData = new Uint8Array(aesDataIn);
    let aesKey = this._aes.encryptBlock(aesData);

    const hdr = new Uint8Array(16);
    hdr[0] = data[0];
    hdr[1] = data[1];
    hdr[2] = data[2];
    aesKey = this._aes.encryptBlock(xorBytes(hdr, aesKey, 16));
    const xorData2 = new Uint8Array(aesKey);

    let plLen = data.length - 3;
    let byteIdx = 3;
    while (plLen > 0) {
      const tmpLen = plLen <= 16 ? plLen : 16;
      const block = new Uint8Array(16);
      for (let i = 0; i < tmpLen; i++) block[i] = data[byteIdx + i];
      aesKey = this._aes.encryptBlock(xorBytes(block, xorData2, 16));
      for (let i = 0; i < 16; i++) xorData2[i] = aesKey[i];
      plLen -= tmpLen;
      byteIdx += tmpLen;
    }

    // nbcrypto.py Zeile 156-162: aes_data[0]=1, aes_data[15]=0, xor_data1[:4]=AES(aes_data)[:4], xor(...,4)
    aesData[0] = 1;
    aesData[15] = 0;
    const s2Key = this._aes.encryptBlock(aesData);
    return xorBytes(s2Key, xorData2, 4);
  }

  /** Verschlüsselt einen unverschlüsselten Frame [5A A5 LEN SRC DST CMD IDX ...data] */
  encrypt(plain) {
    const header = plain.slice(0, 3);
    const plLen = plain.length - 3;
    const pl = plain.slice(3, 3 + plLen);
    const result = new Uint8Array(plLen + 9);
    result[0] = header[0];
    result[1] = header[1];
    result[2] = header[2];

    if (this.it === 0 || this.bleData === null) {
      const crc = crc16Pair(pl); // crc_next(pl) ohne Key -> crc16(pl) (über Body ab Byte 3)
      const enc = this._cryptoNext(pl, null);
      result.set(enc, 3);
      result[plLen + 3] = 0;
      result[plLen + 4] = 0;
      result[plLen + 5] = crc[0];
      result[plLen + 6] = crc[1];
      result[plLen + 7] = 0;
      result[plLen + 8] = 0;
    } else {
      this.it = (this.it + 1) >>> 0;
      const aesData = this._genAesData();
      const enc = this._cryptoNext(pl, aesData);
      aesData[0] = 0x59;
      aesData[15] = plLen & 0xff;
      const crc = this._crcNext(plain, aesData);
      result.set(enc, 3);
      result.set(crc, plLen + 3); // 4 Bytes Tag an Offset pl_len+3 .. pl_len+6
      result[plLen + 7] = (this.it >>> 8) & 0xff;
      result[plLen + 8] = this.it & 0xff;
    }

    return result;
  }

  /**
   * Entschlüsselt Wire-Frame (Länge LEN+13).
   * Gibt { plain, validMac, counter } oder null zurück.
   * Hinweis: Wie im Original wird this.it bei gültigen Paketen aus dem Empfangszähler synchronisiert,
   * aber NUR wenn MAC/Checksum stimmt (schützt vor Fremd-/Echo-Paketen).
   */
  decrypt(data) {
    if (!data || data.length < 13) return null;
    const header = data.slice(0, 3);
    const recvIt = (data[data.length - 2] << 8) | data[data.length - 1];
    const plLen = data.length - 9;
    if (plLen < 4) return null;
    const body = data.slice(3, 3 + plLen);

    if (recvIt === 0 || this.bleData === null) {
      const dec = this._cryptoNext(body, null);
      const plain = concatBytes(header, dec);
      // Prüfsumme über plain[3:] mit tail[2..3]
      const expected = crc16Pair(plain.slice(3));
      const got0 = data[data.length - 4];
      const got1 = data[data.length - 3];
      const validMac = expected[0] === got0 && expected[1] === got1;
      if (!validMac) return null;
      this.it = recvIt;
      // Ble-Key aus INIT-Antwort merken (falls decrypt ausserhalb Handshake läuft)
      return { plain, validMac: true, counter: recvIt };
    }

    const prevIt = this.it;
    this.it = recvIt; // gen_aes_data() nutzt this.it
    const aesData = this._genAesData();
    this.it = prevIt;

    const dec = this._cryptoNext(body, aesData);
    const plain = concatBytes(header, dec);

    const b0 = new Uint8Array(aesData);
    b0[0] = 0x59;
    b0[15] = (plain.length - 3) & 0xff;
    const expectedTag = this._crcNext(plain, b0);
    const gotTag = data.slice(data.length - 6, data.length - 2);
    let validMac = plain.length === 7 + plain[2];
    for (let i = 0; i < 4; i++) {
      if (expectedTag[i] !== gotTag[i]) validMac = false;
    }
    if (!validMac) return null;

    this.it = recvIt;
    return { plain, validMac: true, counter: recvIt };
  }
}

// ---------------------------------------------------------------------------
// 2. Encryption2 (AES-CTR + CBC-MAC) – 1:1 Portierung von nb_crypto.py
// ---------------------------------------------------------------------------

function deriveKey(key1, key2) {
  return deriveKeyPadded(key1 || new Uint8Array(0), key2 && key2.length ? key2 : null);
}

function buildNonce(counter, auth) {
  const n = new Uint8Array(13);
  n[0] = (counter >>> 24) & 0xff;
  n[1] = (counter >>> 16) & 0xff;
  n[2] = (counter >>> 8) & 0xff;
  n[3] = counter & 0xff;
  for (let i = 0; i < 8; i++) n[4 + i] = (auth && auth[i]) || 0;
  n[12] = 0;
  return n;
}

function buildABlock(nonce13, blockI) {
  const b = new Uint8Array(16);
  b[0] = 0x01;
  b.set(nonce13, 1); // 13 Bytes -> Indizes 1..13
  b[14] = 0x00;
  b[15] = blockI & 0xff;
  return b;
}

function buildB0(nonce13, payloadLen) {
  const b = new Uint8Array(16);
  b[0] = 0x59;
  b.set(nonce13, 1);
  b[14] = 0x00;
  b[15] = payloadLen & 0xff;
  return b;
}

export class NbCryptoV2 {
  constructor({ gen2 = false, sync2 = null } = {}) {
    this.gen2 = Boolean(gen2);
    this.ecbInput = gen2 ? FW_DATA : new Uint8Array(16);
    this.sync2 = sync2 || (gen2 ? 0xa5 : 0xb5);
    this.key1 = new Uint8Array(0);
    this.key2 = null;
    this.aes = new Aes128(deriveKey(new Uint8Array(0), null));
    this.auth = new Uint8Array(16);
    this.counter = 0; // 0 = non-SN Modus
    this.rxCounter = 0; // nur für optionale Replay-Erkennung, nie für Entschlüsselung nötig
  }

  setKey(key1, key2) {
    this.key1 = key1 ? new Uint8Array(key1) : new Uint8Array(0);
    this.key2 = key2 && key2.length ? new Uint8Array(key2) : null;
    this.aes = new Aes128(deriveKey(this.key1, this.key2));
  }

  /** Direktes Setzen des fertigen 16-Byte AES-Keys (zum Ausprobieren mehrerer Kandidaten) */
  setRawKey(key16) {
    this.aes = new Aes128(new Uint8Array(key16));
  }

  setAuthParam(auth) {
    this.auth = pad16(auth);
  }

  startSn() {
    this.counter = 1;
  }

  resetSn() {
    this.counter = 0;
  }

  _ctrXor(data, nonce13, startCtr = 1) {
    const out = new Uint8Array(data.length);
    let blockI = startCtr;
    let offset = 0;
    while (offset < data.length) {
      const ks = this.aes.encryptBlock(buildABlock(nonce13, blockI));
      const n = Math.min(16, data.length - offset);
      for (let j = 0; j < n; j++) out[offset + j] = data[offset + j] ^ ks[j];
      offset += n;
      blockI++;
    }
    return out;
  }

  _cbcMac(plaintext, nonce13) {
    const payloadLen = plaintext.length - 3;
    let x = this.aes.encryptBlock(buildB0(nonce13, payloadLen));
    const aad = new Uint8Array(16);
    aad[0] = plaintext[0];
    aad[1] = plaintext[1];
    aad[2] = plaintext[2];
    x = this.aes.encryptBlock(xorBytes(x, aad, 16));

    const payload = plaintext.slice(3);
    for (let offset = 0; offset < payload.length; offset += 16) {
      const block = new Uint8Array(16);
      const n = Math.min(16, payload.length - offset);
      for (let i = 0; i < n; i++) block[i] = payload[offset + i];
      x = this.aes.encryptBlock(xorBytes(x, block, 16));
    }
    return x.slice(0, 4);
  }

  encrypt(plaintext) {
    const header = plaintext.slice(0, 3);
    if (this.counter > 0) {
      this.counter += 1;
      const counter = this.counter;
      const nonce13 = buildNonce(counter, this.auth);
      const rawTag = this._cbcMac(plaintext, nonce13);
      const ciphertext = this._ctrXor(plaintext.slice(3), nonce13, 1);
      const a0ks = this.aes.encryptBlock(buildABlock(nonce13, 0));
      const encTag = xorBytes(rawTag, a0ks, 4);
      return concatBytes(header, ciphertext, encTag, writeU16be(counter & 0xffff));
    }
    const payload = plaintext.slice(3);
    let sum = 0;
    for (let i = 0; i < payload.length; i++) sum += payload[i];
    const checksum = (~sum) & 0xffff;
    const keystream = this.aes.encryptBlock(this.ecbInput);
    const out = new Uint8Array(payload.length);
    for (let offset = 0; offset < payload.length; offset += 16) {
      const n = Math.min(16, payload.length - offset);
      for (let j = 0; j < n; j++) out[offset + j] = payload[offset + j] ^ keystream[j];
    }
    const tail = new Uint8Array([0, 0, checksum & 0xff, (checksum >> 8) & 0xff, 0, 0]);
    return concatBytes(header, out, tail);
  }

  /**
   * Entschlüsselt einen Wire-Frame. Gibt { plain, rc } zurück (rc=0 ok, rc=1 MAC/CSUM falsch) oder null.
   * Verändert NICHT this.counter (TX-Zähler bleibt unabhängig von Empfangspaketen).
   */
  decrypt(cipherframe) {
    if (!cipherframe || cipherframe.length < 9) return null;
    const header = cipherframe.slice(0, 3);
    const tail = cipherframe.slice(cipherframe.length - 6);
    const encBody = cipherframe.slice(3, cipherframe.length - 6);
    const recvCounter = (tail[4] << 8) | tail[5];

    if (recvCounter > 0) {
      const nonce13 = buildNonce(recvCounter, this.auth);
      const plainPayload = this._ctrXor(encBody, nonce13, 1);
      const encTag = tail.slice(0, 4);
      const a0ks = this.aes.encryptBlock(buildABlock(nonce13, 0));
      const recvTag = xorBytes(encTag, a0ks, 4);
      const plaintext = concatBytes(header, plainPayload);
      const expectedTag = this._cbcMac(plaintext, nonce13);
      let ok = true;
      for (let i = 0; i < 4; i++) if (recvTag[i] !== expectedTag[i]) ok = false;
      if (ok && recvCounter > this.rxCounter) this.rxCounter = recvCounter;
      return { plain: plaintext, rc: ok ? 0 : 1 };
    }

    const keystream = this.aes.encryptBlock(this.ecbInput);
    const out = new Uint8Array(encBody.length);
    for (let offset = 0; offset < encBody.length; offset += 16) {
      const n = Math.min(16, encBody.length - offset);
      for (let j = 0; j < n; j++) out[offset + j] = encBody[offset + j] ^ keystream[j];
    }
    const plaintext = concatBytes(header, out);
    let sum = 0;
    for (let i = 3; i < plaintext.length; i++) sum += plaintext[i];
    const expectedCsum = (~sum) & 0xffff;
    const recvCsum = tail[2] | (tail[3] << 8);
    return { plain: plaintext, rc: expectedCsum === recvCsum ? 0 : 1 };
  }
}

// ---------------------------------------------------------------------------
// Passwort-Ableitung Encryption2 (Java java.util.Random + SHA-256)
// ---------------------------------------------------------------------------

export function generatePassword(auth, timeMs = Date.now()) {
  const jsmask = 0xffffffffn;
  const jmask = (1n << 64n) - 1n;
  let j = 0n;
  const a = auth || new Uint8Array(16);
  for (let i = 0; i < a.length; i++) {
    const sb = a[i] < 128 ? a[i] : a[i] - 256;
    const shift = (i % 8) * 8; // 0, 8, 16, 24
    // Java int shift: (sb << shift) als 32-bit signed
    const val = (sb << shift) >> 0;
    j = (j + BigInt(val)) & jmask;
  }
  const timeSigned = BigInt(Math.trunc(timeMs)) & jmask;
  const seed = (timeSigned + j) & jmask;

  // JavaRandom: (seed ^ 0x5DEECE66D) & ((1<<48)-1)
  let rseed = (seed ^ 0x5deece66dn) & ((1n << 48n) - 1n);
  const mult = 0x5deece66dn;
  const add = 0xbn;
  const nextBits = (bits) => {
    rseed = (rseed * mult + add) & ((1n << 48n) - 1n);
    return rseed >> BigInt(48 - bits);
  };
  const nextInt = () => Number(nextBits(32) & jsmask) >>> 0;

  const randomBytes = new Uint8Array(16);
  let idx = 0;
  while (idx < 16) {
    const rnd = nextInt();
    for (let k = 0; k < 4 && idx < 16; k++) {
      randomBytes[idx++] = (rnd >>> (8 * k)) & 0xff;
    }
  }
  return sha256Bytes(randomBytes).slice(0, 16);
}

export function randomAppKey() {
  return randomBytes(16);
}

// ---------------------------------------------------------------------------
// Seriennummern & Regionen (E3 / E3 Pro)
// ---------------------------------------------------------------------------

/**
 * E3-Präfixe (14-stellige SN):
 * - E3:     1TEB = EU (25 km/h), 1TEC = DE (20 km/h) [COC-belegt]
 * - E3 Pro: 1TEG = EU (25 km/h), 1TEH = DE (20 km/h) [COC/DOC-belegt]
 * Die Stellen 5..14 (Individuum) werden beim Regionstest immer beibehalten.
 */
export const REGION_PRESETS = {
  E3: {
    label: 'Ninebot E3',
    variants: [
      { code: 'EU', prefix: '1TEB', name: 'EU (1TEB · 25 km/h)', note: 'Europäische Variante' },
      { code: 'DE', prefix: '1TEC', name: 'DE (1TEC · 20 km/h)', note: 'Deutsche Variante (ABE 20 km/h)' },
      { code: 'US', prefix: '1TEU', name: 'US-Test (1TEU · Ziel 32 km/h)', note: 'US-Regionstest (4. Stelle U) – Funktion firmwareabhängig' },
      { code: 'GLOBAL', prefix: '1TEA', name: 'Global-Test (1TEA · Ziel 32 km/h)', note: 'Internationale Variante – Funktion firmwareabhängig' },
      { code: 'CUSTOM_D', prefix: '1TED', name: 'Custom-Test (1TED)', note: 'Alternatives Regionszeichen D' },
    ],
  },
  'E3-PRO': {
    label: 'Ninebot E3 Pro',
    variants: [
      { code: 'EU', prefix: '1TEG', name: 'EU (1TEG · 25 km/h)', note: 'Europäische Variante' },
      { code: 'DE', prefix: '1TEH', name: 'DE (1TEH · 20 km/h)', note: 'Deutsche Variante (ABE 20 km/h)' },
      { code: 'US', prefix: '1TEU', name: 'US-Test (1TEU · Ziel 32 km/h)', note: 'US-Regionstest (4. Stelle U) – Funktion firmwareabhängig' },
      { code: 'GLOBAL', prefix: '1TEA', name: 'Global-Test (1TEA · Ziel 32 km/h)', note: 'Internationale Variante – Funktion firmwareabhängig' },
      { code: 'CUSTOM_F', prefix: '1TEF', name: 'Custom-Test (1TEF)', note: 'Alternatives Regionszeichen F' },
    ],
  },
};

/** Baut eine 14-stellige SN aus 4-stelligem Präfix und behält Stellen 5..14 der Original-SN. */
export function buildSerialWithPrefix(currentSn, prefix4) {
  const prefix = String(prefix4 || '1TEB')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 4)
    .padEnd(4, 'B');
  const clean = String(currentSn || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  let tail = clean.slice(4, 14);
  if (tail.length < 10) {
    // Falls SN noch nicht bekannt: deterministischer Platzhalter (User sollte echte SN auslesen)
    tail = (tail + '0000000000').slice(0, 10);
  }
  return (prefix + tail).slice(0, 14).toUpperCase();
}

export function describeSerialPrefix(sn) {
  const s = String(sn || '').toUpperCase();
  for (const [modelKey, group] of Object.entries(REGION_PRESETS)) {
    for (const v of group.variants) {
      if (s.startsWith(v.prefix)) return { modelKey, ...v };
    }
  }
  if (s.length >= 4) return { modelKey: null, prefix: s.slice(0, 4), name: `Präfix ${s.slice(0, 4)}` };
  return null;
}

export function formatRegValue(raw, meta) {
  if (!raw || raw.length === 0) return '–';
  if (meta.type === 'ascii') return bytesToAscii(raw, 0, raw.length).trim() || '–';
  let v = 0;
  if (meta.type === 'ver') {
    const n = raw[0] | (raw[1] << 8);
    return `${n >> 8}.${(n >> 4) & 0xf}.${n & 0xf}`;
  }
  if (meta.type === 'u32') {
    v = ((raw[0] | (raw[1] << 8) | (raw[2] << 16) | ((raw[3] << 24) >>> 0))) >>> 0;
  } else {
    v = raw[0] | ((raw[1] || 0) << 8);
    if (meta.type === 'i16' && v & 0x8000) v -= 0x10000;
  }
  if (meta.scale) v = Math.round(v * meta.scale * 100) / 100;
  return meta.unit ? `${v} ${meta.unit}` : String(v);
}

export function parseHexOrBase64Key(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  // NSKeyedArchiver-Plist-Ausschnitt: {length = 16, bytes = 0x0011…eeff}
  const plist = s.match(/bytes\s*=\s*0x([0-9a-fA-F]{32})(?![0-9a-fA-F])/);
  const hexClean = plist ? plist[1] : s.replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
  if (hexClean.length === 32) {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = parseInt(hexClean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  // Base64 (auch URL-safe oder NSKeyedArchiver-Plist-Eintrag)
  try {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64);
    if (bin.length === 16) {
      const out = new Uint8Array(16);
      for (let i = 0; i < 16; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
  } catch {
    // kein gültiges Base64
  }
  void asciiToBytes;
  return null;
}
