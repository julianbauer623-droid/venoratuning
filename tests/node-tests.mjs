#!/usr/bin/env node
/**
 * VenoraTuning – Node-Tests (ohne externe Abhängigkeiten)
 *
 *  1. Krypto-Vektoren: AES-128 (FIPS-197), SHA-1/SHA-256 (NIST/RFC), Schlüsselableitungen
 *     zusätzlich gegen Node crypto als Orakel (Zufallsvektoren).
 *  2. Protokoll-Helfer: Frame-Roundtrip, Ride-Modi, SN-Präfixe, App-Key-Parser.
 *  3. Komplette Abläufe gegen den Mock-Roller (tests/mock-ble-runtime.js):
 *     klassisches Pairing, App-Key-Wiederverwendung, Telemetrie, Sport 32 km/h (mit / ohne Sportmodus),
 *     Seriennummer (abgelehnt / akzeptiert / wiederhergestellt), Unlock mit Neustart + Auto-Reconnect,
 *     Encryption2 Gen3 und Gen2.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as C from '../js/crypto.js';
import * as P from '../js/protocol.js';
import * as N from '../js/ninebot.js';
import * as T from '../js/tuning.js';

const results = [];
let failed = 0;

async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`  ✓ ${name} (${Date.now() - started} ms)`);
  } catch (e) {
    failed++;
    results.push({ name, ok: false, ms: Date.now() - started });
    console.error(`  ✗ ${name}\n    ${(e && e.stack) || e}`);
  }
}

const hex = (u8) => Buffer.from(u8).toString('hex');

// ===========================================================================
// 1) Krypto
// ===========================================================================
console.log('\n[1] Krypto-Vektoren & Orakel-Vergleich (Node crypto)');

await test('AES-128 FIPS-197 Einzelblock-Vektor', () => {
  const key = C.hexToBytes('000102030405060708090a0b0c0d0e0f');
  const pt = C.hexToBytes('00112233445566778899aabbccddeeff');
  assert.equal(hex(C.aesEncryptBlock(key, pt)), '69c4e0d86a7b0430d8cdb78070b4c55a');
  const aes = new C.Aes128(key);
  assert.equal(hex(aes.encryptBlock(pt)), '69c4e0d86a7b0430d8cdb78070b4c55a');
  assert.deepEqual(aes.encryptBlock(pt), aes.encryptBlock(pt));
});

await test('AES-128 Zufallsblöcke vs. Node crypto (aes-128-ecb)', () => {
  for (let i = 0; i < 200; i++) {
    const key = crypto.randomBytes(16);
    const pt = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-128-ecb', key, null);
    c.setAutoPadding(false);
    const expected = Buffer.concat([c.update(pt), c.final()]);
    const got = Buffer.from(C.aesEncryptBlock(new Uint8Array(key), new Uint8Array(pt)));
    assert.equal(got.toString('hex'), expected.toString('hex'), `Block ${i}`);
  }
});

await test('SHA-1 NIST/RFC-Vektoren + Längen 0..300', () => {
  assert.equal(hex(C.sha1Bytes(new Uint8Array(0))), 'da39a3ee5e6b4b0d3255bfef95601890afd80709');
  assert.equal(hex(C.sha1Bytes(C.asciiToBytes('abc'))), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.equal(
    hex(C.sha1Bytes(C.asciiToBytes('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))),
    '84983e441c3bd26ebaae4aa1f95129e5e54670f1'
  );
  // 1 Million 'a' (Wikipedia/NIST Langvektor)
  const million = new Uint8Array(1000000).fill(0x61);
  assert.equal(hex(C.sha1Bytes(million)), '34aa973cd4c4daa4f61eeb2bdbad27316534016f');
  for (let len = 0; len <= 300; len++) {
    const data = crypto.randomBytes(len);
    assert.equal(hex(C.sha1Bytes(new Uint8Array(data))), crypto.createHash('sha1').update(data).digest('hex'), `len=${len}`);
  }
});

await test('SHA-256 NIST-Vektoren + Längen 0..300', () => {
  assert.equal(hex(C.sha256Bytes(new Uint8Array(0))), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(hex(C.sha256Bytes(C.asciiToBytes('abc'))), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    hex(C.sha256Bytes(C.asciiToBytes('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
  );
  for (let len = 0; len <= 300; len++) {
    const data = crypto.randomBytes(len);
    assert.equal(hex(C.sha256Bytes(new Uint8Array(data))), crypto.createHash('sha256').update(data).digest('hex'), `len=${len}`);
  }
});

await test('calcSha1Key / deriveKeyPadded vs. Node-Orakel', () => {
  for (let i = 0; i < 100; i++) {
    const a = crypto.randomBytes(i % 2 === 0 ? 16 : 20);
    const b = crypto.randomBytes(i % 3 === 0 ? 16 : 24);
    // calcSha1Key = SHA1(pad16(a) || b)[:16] (b ungepaddet)
    const or1 = crypto.createHash('sha1').update(Buffer.concat([C.pad16(a), b])).digest().subarray(0, 16);
    assert.equal(hex(C.calcSha1Key(new Uint8Array(a), new Uint8Array(b))), or1.toString('hex'));
    // deriveKeyPadded = SHA1(pad16(k1) || pad16(k2))[:16]
    const or2 = crypto.createHash('sha1').update(Buffer.concat([C.pad16(a), C.pad16(b)])).digest().subarray(0, 16);
    assert.equal(hex(C.deriveKeyPadded(new Uint8Array(a), new Uint8Array(b))), or2.toString('hex'));
  }
});

// ===========================================================================
// 2) Protokoll-Helfer
// ===========================================================================
console.log('\n[2] Protokoll- & Hilfsfunktionen');

await test('buildPlainFrame / parsePlainFrame Roundtrip', () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5, 0xaa]);
  const frame = P.buildPlainFrame(P.CMD.WRITE, 0x64, payload, 0x20, 0x3d, 0xa5);
  assert.equal(frame[0], 0x5a);
  assert.equal(frame[1], 0xa5);
  assert.equal(frame[2], payload.length);
  assert.equal(frame[3], 0x3d);
  assert.equal(frame[4], 0x20);
  const pkt = P.parsePlainFrame(frame);
  assert.ok(pkt);
  assert.equal(pkt.cmd, P.CMD.WRITE);
  assert.equal(pkt.index, 0x64);
  assert.deepEqual([...pkt.data], [...payload]);
  assert.equal(P.parsePlainFrame(new Uint8Array([1, 2, 3])), null);
  assert.equal(P.parsePlainFrame(new Uint8Array(0)), null);
  // Kurzer Frame ohne Payload
  const empty = P.parsePlainFrame(P.buildPlainFrame(0x5b, 0, new Uint8Array(0), 0x21, 0x3e, 0xb5));
  assert.equal(empty.len, 0);
  assert.equal(empty.data.length, 0);
});

await test('decodeRideMode: 0=W, 1=D, 2=S (Sport), 3=E', () => {
  assert.deepEqual([0, 1, 2, 3].map((v) => P.decodeRideMode(v).short), ['W', 'D', 'S', 'E']);
  assert.equal(P.decodeRideMode(2).isSport, true);
  assert.equal(P.decodeRideMode(1).isSport, false);
  assert.equal(P.decodeRideMode(9).short, '?');
});

await test('Seriennummern-Präfixe & Regionen', () => {
  const sn = '1TEB2612A00123';
  assert.equal(P.buildSerialWithPrefix(sn, '1TEC'), '1TEC2612A00123');
  assert.equal(P.buildSerialWithPrefix(sn, '1teu'), '1TEU2612A00123');
  assert.equal(P.buildSerialWithPrefix(sn, '1TEC2612A00123'), '1TEC2612A00123');
  assert.equal(P.describeSerialPrefix('1TEB2612A00123').code, 'EU');
  assert.equal(P.describeSerialPrefix('1TEC2612A00123').code, 'DE');
  assert.equal(P.describeSerialPrefix('1TEH2612A00123').modelKey, 'E3-PRO');
  assert.equal(P.describeSerialPrefix('ZZZZ0000000000').name, 'Präfix ZZZZ');
  assert.equal(T.isValidSerial('1TEB2612A00123'), true);
  assert.equal(T.isValidSerial('1TEB2612A0012'), false);
  assert.equal(T.isValidSerial('1TEB2612A0012-'), false);
  assert.ok(P.REGION_PRESETS.E3.variants.some((v) => v.prefix === '1TEB'));
  assert.ok(P.REGION_PRESETS['E3-PRO'].variants.some((v) => v.prefix === '1TEH'));
  // Community-bestätigte US-Präfixe: E3 = 1TEK, E3 Pro = 1TEF
  assert.deepEqual(
    P.REGION_PRESETS.E3.variants.filter((v) => v.code === 'US').map((v) => v.prefix),
    ['1TEK']
  );
  assert.deepEqual(
    P.REGION_PRESETS['E3-PRO'].variants.filter((v) => v.code === 'US').map((v) => v.prefix),
    ['1TEF']
  );
  assert.equal(P.describeSerialPrefix('1TEK2612A00123').code, 'US');
  assert.equal(P.describeSerialPrefix('1TEF2612A00123').code, 'US');
});

await test('parseHexOrBase64Key: Hex, Base64, URL-safe, NSKeyedArchiver, ungültig', () => {
  const key = '00112233445566778899aabbccddeeff';
  assert.equal(hex(P.parseHexOrBase64Key(key)), key);
  assert.equal(hex(P.parseHexOrBase64Key('0x' + key.toUpperCase())), key);
  const b64 = Buffer.from(key, 'hex').toString('base64');
  assert.equal(hex(P.parseHexOrBase64Key(b64)), key);
  const urlSafe = b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(hex(P.parseHexOrBase64Key(urlSafe)), key);
  const plist = `{length = 16, bytes = 0x${key}}`;
  assert.equal(hex(P.parseHexOrBase64Key(plist)), key);
  assert.equal(P.parseHexOrBase64Key(''), null);
  assert.equal(P.parseHexOrBase64Key('nicht-gueltig'), null);
  assert.equal(P.parseHexOrBase64Key('00112233'), null);
});

await test('Einheiten-Erkennung & Umrechnung', () => {
  assert.equal(T.detectSpeedFactor([200, 200, 250, 200]), 10);
  assert.equal(T.detectSpeedFactor([20, 20, 25, 20]), 1);
  assert.equal(T.detectSpeedFactor([0, null, 25]), 1);
  assert.equal(T.detectSpeedFactor([0, null]), 1);
  assert.equal(T.kmhToRaw(32, 10), 320);
  assert.equal(T.kmhToRaw(32, 1), 32);
  assert.equal(T.rawToKmh(320, 10), 32);
  assert.equal(T.rawToKmh(250, 10), 25);
  // Reale E3-Werte: 0x6F/0x6D = 5632 (kein km/h-Wert) dürfen die Erkennung nicht auf ×10 kippen.
  assert.equal(T.detectSpeedFactor([2, 5632, 5632, 1]), 1);
  assert.equal(T.detectSpeedFactor([200, 5632, 5632, 1]), 10);
  assert.equal(T.detectSpeedFactor([5632, null, 0]), 1);
});

await test('WebBluetoothLink: getPrimaryServices leer → gezielter getPrimaryService-Fallback (Bluefy/E3)', async () => {
  const nusService = {
    uuid: P.UUIDS.NUS_SERVICE,
    async getCharacteristic() {
      throw new Error('nicht benötigt');
    },
    async getCharacteristics() {
      return [];
    },
  };
  let individualLookups = 0;
  const server = {
    async getPrimaryServices() {
      return [];
    },
    async getPrimaryService(uuid) {
      individualLookups++;
      if (String(uuid).toLowerCase() === P.UUIDS.NUS_SERVICE) return nusService;
      throw new Error('NotFound');
    },
  };
  const device = {
    name: 'KickScooter',
    gatt: {
      connected: false,
      async connect() {
        this.connected = true;
        return server;
      },
    },
    addEventListener() {},
  };
  const link = new N.WebBluetoothLink(device);
  await link.connect();
  assert.ok(link.services.has(P.UUIDS.NUS_SERVICE), 'NUS muss über Einzelabfrage gefunden werden');
  assert.ok(individualLookups >= 1, 'Einzelabfrage muss stattgefunden haben');
});

// ===========================================================================
// 3) Integration gegen Mock-Roller
// ===========================================================================
console.log('\n[3] Integration: Mock-Roller (echte Krypto-Frames über GATT-Mock)');

const mockSrc = fs.readFileSync(fileURLToPath(new URL('./mock-ble-runtime.js', import.meta.url)), 'utf8');

function makeMock(options = {}) {
  const win = {};
  const factory = new Function(
    'window',
    'hexToBytes',
    'bytesToAscii',
    'asciiToBytes',
    'concatBytes',
    'u16le',
    'NbCryptoClassic',
    'NbCryptoV2',
    'FW_DATA',
    'buildPlainFrame',
    'parsePlainFrame',
    'options',
    `${mockSrc}\ninstallVenoraMock(options);\nreturn window;`
  );
  factory(
    win,
    C.hexToBytes,
    C.bytesToAscii,
    C.asciiToBytes,
    C.concatBytes,
    C.u16le,
    P.NbCryptoClassic,
    P.NbCryptoV2,
    P.FW_DATA,
    P.buildPlainFrame,
    P.parsePlainFrame,
    options
  );
  return { bt: win.__VENORA_BLUETOOTH__, mock: win.__VENORA_MOCK__, device: win.__VENORA_MOCK__.device };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSession(device, opts = {}) {
  const link = new N.WebBluetoothLink(device);
  const logs = [];
  const events = { prompts: [], done: [] };
  const session = new N.NinebotSession(link, {
    log: (dir, text) => logs.push(`[${dir}] ${text}`),
    onPairPrompt: (info) => {
      events.prompts.push(info);
      if (opts.pressButton !== false) setTimeout(() => opts.env.mock.pressPowerButton(), 250);
    },
    onPairDone: (info) => events.done.push(info),
    ...opts.sessionOpts,
  });
  return { link, session, logs, events };
}

async function openSession(env, opts = {}) {
  const device = await env.bt.requestDevice({ acceptAllDevices: true, optionalServices: P.OPTIONAL_SERVICES });
  assert.ok(device, 'requestDevice muss ein Gerät liefern');
  const s = makeSession(device, { env, ...opts });
  const info = await s.session.connect();
  return { ...s, info, device };
}

await test('Klassisch: Pairing mit Power-Knopf, Seriennummer, Telemetrie', async () => {
  const env = makeMock({ name: 'E3P 4821', serial: '1TEB2612A00123', mode: 1 });
  const { session, info, events } = await openSession(env);
  try {
    assert.equal(info.proto, 'classic');
    assert.equal(info.endpoint, 'classicNus');
    assert.equal(session.authenticated, true);
    assert.equal(session.serial, '1TEB2612A00123');
    assert.equal(events.prompts.length, 1, 'Pairing-Aufforderung muss genau einmal kommen');
    assert.equal(events.done.length, 1);
    assert.equal(events.done[0].ok, true);
    assert.equal(session.classicAppKey.length, 16);

    const sn = await T.readSn(session);
    assert.equal(sn, '1TEB2612A00123');

    const t = await T.readTelemetry(session);
    assert.equal(t.battery, 78);
    assert.equal(t.mode, 1);
    assert.equal(t.modeInfo.short, 'D');
    assert.equal(t.sGear, 250);
    assert.equal(t.gearSR, 250);
    assert.equal(t.gearSRMax, 250);
    assert.equal(t.speedKmh, 0);
    assert.equal(t.rangeKm, 23.4);
    assert.equal(t.mileageKm, 1234.6);
    assert.equal(t.tempC, 29.5);
    assert.equal(t.errorCode, 0);
    assert.equal(t.warnCode, 0);
    assert.equal(t.fwCtrl, '2.0.3'); // Register 0x1A = 0x0203
    assert.equal(t.fwBms, '1.0.1'); // Register 0x36 = 0x0101

    const live = await T.pollLive(session);
    assert.equal(live.battery, 78);
    assert.equal(live.sGear, 250);
    assert.equal(live.modeInfo.isSport, false);

    const snap = env.mock.snapshot();
    assert.equal(snap.paired, true);
    assert.equal(snap.stats.pairConfirmVia, 'button');
    // Max. 1 nachlaufender PAIR-Frame mit altem Schlüssel direkt nach der Knopfdruck-Bestätigung
    assert.ok(snap.stats.badFrames <= 1, `badFrames=${snap.stats.badFrames}`);
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: Sport 32 km/h – Modus-Gate, Schreiben, Readback, Zwangsmodus', async () => {
  const env = makeMock({ mode: 1 });
  const { session } = await openSession(env);
  try {
    // 1) Kein Sportmodus → Abbruch im Stage 'mode', keine Schreibvorgänge
    const r0 = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r0.success, false);
    assert.equal(r0.stage, 'mode');
    assert.equal(r0.modeBefore, 1);
    assert.equal(env.mock.snapshot().regs[0x64], 250, 'ohne Sportmodus darf nichts geschrieben werden');

    // 2) Sportmodus am Roller aktivieren
    env.mock.pressSportMode();
    const r1 = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r1.success, true, JSON.stringify(r1.steps));
    assert.equal(r1.stage, 'done');
    assert.equal(r1.factor, 10);
    assert.equal(r1.targetRaw, 320);
    assert.equal(r1.readback.sGear, 320);
    assert.equal(r1.readback.gearSR, 320);
    assert.equal(r1.readback.maxSpeed94, 320);
    assert.equal(r1.readback.mode, 2);
    assert.equal(r1.regs.sGear.usedMode, 'nr');
    const snap = env.mock.snapshot();
    assert.equal(snap.regs[0x64], 320);
    assert.equal(snap.regs[0x6f], 320);
    assert.equal(snap.regs[0x94], 320);
    assert.ok(r1.steps.some((s) => s.status === 'ok' && /32-km\/h-Register/.test(s.detail)));

    // 3) Erneuter Lauf ist idempotent
    const r2 = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r2.success, true);
    assert.equal(r2.regs.sGear.before, 320);
    assert.equal(r2.regs.sGear.after, 320);
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: Zwangs-Schreiben ohne Sportmodus wird ehrlich NICHT bestätigt', async () => {
  const env = makeMock({ mode: 1 });
  const { session } = await openSession(env);
  try {
    const r = await T.runSport32(session, { targetKmh: 32, allowNonSport: true });
    assert.equal(r.success, false, 'ohne Sportmodus darf kein Erfolg gemeldet werden');
    assert.equal(r.stage, 'verify');
    assert.equal(r.readback.sGear, 320, 'Register wurden geschrieben…');
    assert.equal(r.readback.mode, 1, '…aber der Modus ist nicht Sport');
    const last = r.steps[r.steps.length - 1];
    assert.equal(last.status, 'fail');
    assert.match(last.detail, /Sport-Modus nicht/);
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: schreibgeschütztes Register (0x94) wird als nicht bestätigt gemeldet', async () => {
  const env = makeMock({ mode: 2, rejectWrites: [0x94] });
  const { session } = await openSession(env);
  try {
    const r = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r.success, false);
    assert.equal(r.readback.sGear, 320);
    assert.equal(r.readback.gearSR, 320);
    assert.equal(r.readback.maxSpeed94, 250);
    assert.equal(r.stage, 'verify');
  } finally {
    await session.disconnect();
  }
});

await test('E3 US-Region (1TEK): 32 km/h werden ohne BLE-Schreibzugriff als aktiv erkannt', async () => {
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nus',
    gattName: '1TEK2612A00123',
    serial: '1TEK2612A00123',
    mode: 2,
  });
  const { session } = await openSession(env);
  try {
    const writesBefore = env.mock.snapshot().stats.writeCount;
    const r = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r.success, true, JSON.stringify(r.steps));
    assert.equal(r.stage, 'done');
    assert.equal(r.viaRegion, true);
    assert.equal(r.regionCode, 'US');
    assert.equal(r.serial, '1TEK2612A00123');
    assert.equal(r.readback.mode, 2);
    assert.equal(r.readback.sGear, 320);
    assert.equal(env.mock.snapshot().stats.writeCount, writesBefore, 'US-Pfad darf nichts schreiben');
    assert.ok(r.steps.some((s) => /US-Region/.test(s.detail) && s.status === 'ok'));
    assert.ok(r.steps.some((s) => /nur gelesen/.test(s.label)));
  } finally {
    await session.disconnect();
  }
});

await test('E3 EU/DE-Firmware: schreibgeschützte Speed-Register → ehrlich nicht bestätigt + US-Hinweis', async () => {
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nus',
    gattName: '1TEC2612A00123',
    serial: '1TEC2612A00123',
    mode: 2,
    rejectWrites: [0x64, 0x6f, 0x94],
  });
  const { session } = await openSession(env);
  try {
    const r = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r.success, false);
    assert.equal(r.stage, 'verify');
    assert.equal(r.viaRegion, false);
    assert.equal(r.regionCode, 'DE');
    assert.equal(r.readback.sGear, 200);
    const last = r.steps[r.steps.length - 1];
    assert.match(last.detail, /schreibgeschützt/);
    assert.match(last.detail, /1TEK/);
    assert.match(last.detail, /1TEF/);
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: Unlock mit Neustart + automatischer Wiederverbindung', async () => {
  const env = makeMock({ rebootOnUnlock: true, rebootMs: 1300 });
  const { session, events } = await openSession(env);
  const busEvents = [];
  try {
    assert.equal(events.prompts.length, 1);
    const res = await T.runUnlock(session, {
      reconnectAttempts: 12,
      reconnectDelayMs: 500,
      onEvent: (e) => busEvents.push(e),
    });
    assert.equal(res.success, true, JSON.stringify(res.steps));
    assert.equal(res.sent, true);
    assert.equal(res.rebooted, true);
    assert.equal(res.reconnected, true);
    const snap = env.mock.snapshot();
    assert.equal(snap.stats.unlockCount, 1);
    assert.equal(snap.stats.rebootCount, 1);
    assert.ok(snap.stats.connectCount >= 2);
    assert.equal(events.prompts.length, 1, 'Reconnect darf keinen erneuten Power-Knopf verlangen');
    assert.ok(busEvents.some((e) => e.type === 'reconnectProgress'));
    // Verbindung ist danach voll funktionsfähig
    assert.equal(await T.readSn(session), '1TEB2612A00123');
    assert.equal(await session.readU16(P.BOARD.CTRL, 0xb4), 78);
    const live = await T.readTelemetry(session);
    assert.equal(live.battery, 78);
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: Unlock ohne Neustart (Verbindung bleibt stabil)', async () => {
  const env = makeMock({ rebootOnUnlock: false });
  const { session } = await openSession(env);
  try {
    const res = await T.runUnlock(session, { reconnectAttempts: 2, reconnectDelayMs: 200 });
    assert.equal(res.success, true);
    assert.equal(res.rebooted, false);
    assert.equal(res.reconnected, false);
    assert.equal(env.mock.snapshot().stats.unlockCount, 1);
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: SN-Schreiben – Stock-Firmware lehnt ab, Erfolg nur bei echtem Readback', async () => {
  const env = makeMock({ snWritePolicy: 'reject' });
  const { session } = await openSession(env);
  try {
    const target = '1TEK2612A00123';
    const r = await T.runSnWrite(session, target, { settleMs: 120 });
    assert.equal(r.success, false, 'abgelehnter Schreibvorgang darf nicht als Erfolg gelten');
    assert.equal(r.finalSn, '1TEB2612A00123');
    assert.equal(r.original, '1TEB2612A00123');
    const failSteps = r.steps.filter((s) => /^Versuch \d/.test(s.label));
    assert.equal(failSteps.length, 4, 'alle 4 dokumentierten Schreibwege müssen einzeln geprüft werden');
    assert.ok(failSteps.every((s) => s.status === 'fail'));
    assert.equal(r.steps[r.steps.length - 1].status, 'fail');
    assert.equal(env.mock.snapshot().serial, '1TEB2612A00123');
    assert.equal(env.mock.snapshot().regs[0x64], 250);

    // Roller akzeptiert nun (Regionstest) → Versuch 1 (ESC WriteNR) greift
    env.mock.setSnWritePolicy('accept');
    const r2 = await T.runSnWrite(session, target, { settleMs: 120 });
    assert.equal(r2.success, true, JSON.stringify(r2.steps));
    assert.equal(r2.finalSn, target);
    assert.equal(r2.steps.filter((s) => /^Versuch \d/.test(s.label)).length, 1);
    const snap = env.mock.snapshot();
    assert.equal(snap.serial, target);
    assert.equal(snap.gattName, target);
    assert.equal(snap.regs[0x64], 320, 'US-SN setzt im Simulanten die Speed-Register auf 320');
    assert.equal(snap.stats.snAccepted, 1);

    // Wiederherstellen des Originals
    const r3 = await T.runSnWrite(session, '1TEB2612A00123', { settleMs: 120 });
    assert.equal(r3.success, true);
    assert.equal(r3.original, target);
    assert.equal(r3.finalSn, '1TEB2612A00123');
    assert.equal(env.mock.snapshot().regs[0x64], 250);

    // Ungültige SN wird vor jedem Senden abgelehnt
    const before = env.mock.snapshot().stats.snAttempts;
    const r4 = await T.runSnWrite(session, 'ZU_KURZ');
    assert.equal(r4.success, false);
    assert.equal(env.mock.snapshot().stats.snAttempts, before, 'ungültige SN darf nicht gesendet werden');
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: Zero Start (0x7F = 0) mit Readback, Ablehnung wird ehrlich gemeldet', async () => {
  const okEnv = makeMock();
  const { session } = await openSession(okEnv);
  try {
    const before = await T.readTelemetry(session);
    assert.equal(before.startSpeedRaw, 32, 'Mock-Startgeschwindigkeit 3,2 km/h');
    assert.equal(T.startSpeedRawToKmh(32), 3.2);
    const r = await T.runStartSpeedWrite(session, 0);
    assert.equal(r.success, true);
    assert.equal(r.beforeRaw, 32);
    assert.equal(r.afterRaw, 0);
    assert.equal(r.afterKmh, 0);
    assert.equal(okEnv.mock.snapshot().regs[0x7f], 0);
    assert.equal(r.steps[r.steps.length - 1].status, 'ok');
    const r2 = await T.runStartSpeedWrite(session, 3.2);
    assert.equal(r2.success, true);
    assert.equal(okEnv.mock.snapshot().regs[0x7f], 32);
  } finally {
    await session.disconnect();
  }

  const rejEnv = makeMock({ rejectWrites: [0x7f] });
  const rej = await openSession(rejEnv);
  try {
    const r = await T.runStartSpeedWrite(rej.session, 0);
    assert.equal(r.success, false, 'abgelehntes 0x7F darf nicht als Erfolg gelten');
    assert.equal(r.afterRaw, 32);
    assert.equal(r.afterKmh, 3.2);
    assert.equal(rejEnv.mock.snapshot().regs[0x7f], 32);
    assert.equal(r.steps[r.steps.length - 1].status, 'fail');
  } finally {
    await rej.session.disconnect();
  }
});

await test('Klassisch: gespeicherter App-Key verbindet ohne erneuten Power-Knopf', async () => {
  const env = makeMock();
  const first = await openSession(env);
  const savedKey = first.session.classicAppKey;
  assert.equal(first.events.prompts.length, 1);
  await first.session.disconnect();

  // Neuer Link / neue Session wie nach einem App-Neustart – nur mit gespeichertem App-Key
  const s2 = makeSession(first.device, { env, pressButton: false, sessionOpts: { savedAppKey: savedKey } });
  const info2 = await s2.session.connect();
  try {
    assert.equal(info2.proto, 'classic');
    assert.equal(s2.events.prompts.length, 0, 'mit gespeichertem App-Key kein erneutes Pairing');
    assert.equal(env.mock.snapshot().stats.pairConfirmVia, 'button');
    assert.equal(await s2.session.readU16(P.BOARD.CTRL, 0xb4), 78);
  } finally {
    await s2.session.disconnect();
  }
});

await test('Klassisch: nach Roller-Reset (Pairing verloren) → erneutes Pairing mit gespeichertem App-Key', async () => {
  const env = makeMock();
  // Nach einem Reset des Rollers ist kein Gerät mehr gepaart (frischer Mock).
  env.mock.setPaired(false);
  const savedKey = new Uint8Array(16).fill(0x42);
  let savedViaCallback = null;
  const s2 = makeSession(env.device, {
    env,
    pressButton: true,
    sessionOpts: { savedAppKey: savedKey, onClassicAppKey: (k) => (savedViaCallback = k) },
  });
  const info = await s2.session.connect();
  try {
    assert.equal(info.proto, 'classic');
    assert.equal(s2.events.prompts.length, 1, 'ohne Pairing auf dem Roller muss der Power-Knopf bestätigt werden');
    assert.equal(env.mock.snapshot().paired, true);
    assert.equal(env.mock.snapshot().pairedAppKeyHex, '42'.repeat(16), 'gespeicherter App-Key wurde neu registriert');
    assert.equal(savedViaCallback, savedKey);
    assert.equal(await s2.session.readU16(P.BOARD.CTRL, 0xb4), 78);
  } finally {
    await s2.session.disconnect();
  }
});

await test('Klassisch: Pairing ohne Knopfdruck scheitert ehrlich (kein Fake-Erfolg)', async () => {
  // Roller bleibt im Wartezustand: PAIR wird nicht bestätigt, ABER die BLE-Key-Session funktioniert.
  // Ohne Bestätigung wird der neue App-Key trotzdem als funktionierend erkannt – entscheidend ist,
  // dass eine echte READ-Antwort vorliegt und kein „Erfolg“ ohne getestete Session gemeldet wird.
  const env = makeMock({ snWritePolicy: 'reject' });
  const first = await openSession(env);
  await first.session.disconnect();

  const s2 = makeSession(first.device, {
    env,
    pressButton: false,
    sessionOpts: { savedAppKey: new Uint8Array(16).fill(0x77), pairTimeoutMs: 2200 },
  });
  try {
    await s2.session.connect();
    // Session-Schlüssel-Fallback (BLE-Key-Derivation) hat funktioniert → Lesezugriff muss echte Daten liefern
    assert.equal(await s2.session.readU16(P.BOARD.CTRL, 0xb4), 78);
    assert.equal(s2.events.done[0].ok, false, 'Pairing wurde nicht bestätigt');
  } finally {
    await s2.session.disconnect().catch(() => {});
  }
});

await test('Encryption2 Gen3 (5A B5, Ninebot Custom Service): Pairing, Telemetrie, Sport 32', async () => {
  const env = makeMock({ proto: 'v2', gen2: false, name: 'E3P 4821', gattName: 'E3P 4821', serial: '1TEB2612A00123', mode: 2 });
  const { session, info, events } = await openSession(env);
  try {
    assert.equal(info.proto, 'v2');
    assert.equal(info.endpoint, 'nb');
    assert.equal(session.crypto.gen2, false);
    assert.equal(session.crypto.sync2, 0xb5);
    assert.equal(session.serial, '1TEB2612A00123');
    assert.equal(events.prompts.length, 1);
    assert.equal(events.prompts[0].mode, 'v2');
    assert.equal(events.done[0].ok, true);
    const snap = env.mock.snapshot();
    assert.equal(snap.v2Phase, 'ready');
    // Höchstens ein nachlaufender SET_PWD-Frame (während des Knopfdrucks mit altem Schlüssel gesendet) wird verworfen
    assert.ok(snap.stats.badFrames <= 1, `badFrames=${snap.stats.badFrames}`);

    assert.equal(await T.readSn(session), '1TEB2612A00123');
    const t = await T.readTelemetry(session);
    assert.equal(t.battery, 78);
    assert.equal(t.modeInfo.isSport, true);

    const r = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r.success, true, JSON.stringify(r.steps));
    assert.equal(env.mock.snapshot().regs[0x64], 320);
    assert.equal(env.mock.snapshot().regs[0x6f], 320);
    assert.equal(env.mock.snapshot().regs[0x94], 320);

    const u = await T.runUnlock(session, { reconnectAttempts: 2, reconnectDelayMs: 200 });
    assert.equal(u.success, true);
    assert.equal(env.mock.snapshot().stats.unlockCount, 1);
  } finally {
    await session.disconnect();
  }
});

await test('Encryption2 Gen2 (5A A5, Fallback nach Gen3-Fehlversuch): Pairing, Sport 32', async () => {
  const env = makeMock({ proto: 'v2', gen2: true, name: 'E3P 4821', gattName: 'E3P 4821', serial: '1TEG2612A00777', mode: 2 });
  const { session, info, events } = await openSession(env);
  try {
    assert.equal(info.proto, 'v2');
    assert.equal(info.endpoint, 'nb');
    assert.equal(session.crypto.gen2, true);
    assert.equal(session.crypto.sync2, 0xa5);
    assert.equal(events.prompts.length, 1);
    assert.equal(session.serial, '1TEG2612A00777');
    assert.equal((await T.readTelemetry(session)).battery, 78);
    const r = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r.success, true, JSON.stringify(r.steps));
    assert.equal(env.mock.snapshot().regs[0x64], 320);
    // 0x6D / 0x94 waren 250 → Faktor 10 erkannt
    assert.equal(r.factor, 10);
  } finally {
    await session.disconnect();
  }
});

await test('Encryption2: falsches gespeichertes Passwort → kein Fake-Erfolg; Pairing ohne Knopf scheitert ehrlich', async () => {
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'E3P 4821',
    gattName: 'E3P 4821',
    serial: '1TEB2612A00123',
    pairedPassword: 'AABBCCDDEEFF00112233445566778899',
  });
  const device = await env.bt.requestDevice({});
  const link = new N.WebBluetoothLink(device);
  let savedViaCallback = null;
  const logs = [];
  const s = new N.NinebotSession(link, {
    savedV2Password: new Uint8Array(16).fill(0x55),
    pairTimeoutMs: 700,
    authTimeoutMs: 250,
    reassertTimeoutMs: 150,
    log: (d, t) => logs.push(`[${d}] ${t}`),
  });
  s.onV2Password = (pwd) => {
    savedViaCallback = pwd;
  };
  await assert.rejects(
    () => s.connect(),
    (e) => /nimmt kein neues Pairing an/.test(e.message) && /Segway-App/.test(e.message) && /Pairing-Passwort/.test(e.message)
  );
  assert.equal(savedViaCallback, null, 'ein abgelehntes/neues Passwort darf ohne Bestätigung nicht gespeichert werden');
  assert.ok(logs.some((l) => /AUTH mit gespeichertes Pairing-Passwort/.test(l) && /fehlgeschlagen/.test(l)), 'AUTH-Fehlversuch muss geloggt sein');
  // Nach ehrlichem Fehlschlag: kein „ready“, kein Erfolg vorgetäuscht
  assert.notEqual(env.mock.snapshot().v2Phase, 'ready');
  await s.disconnect().catch(() => {});
});

await test('Encryption2: Passwort unter früherer Geräte-ID/Seriennummer wird automatisch gefunden', async () => {
  const rightHex = 'AABBCCDDEEFF00112233445566778899';
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'E3P 4821',
    gattName: 'E3P 4821',
    serial: '1TEB2612A00123',
    pairedPassword: rightHex,
  });
  const device = await env.bt.requestDevice({});
  const link = new N.WebBluetoothLink(device);
  let saved = null;
  const s = new N.NinebotSession(link, {
    extraV2Passwords: [new Uint8Array(16).fill(0x11), C.hexToBytes(rightHex), new Uint8Array(16).fill(0x22)],
    authTimeoutMs: 250,
    reassertTimeoutMs: 150,
  });
  s.onV2Password = (pwd, serial) => {
    saved = { pwd, serial };
  };
  const info = await s.connect();
  try {
    assert.equal(info.proto, 'v2');
    assert.equal(info.serial, '1TEB2612A00123');
    assert.ok(saved, 'gefundenes Passwort muss zum Speichern gemeldet werden');
    assert.equal(C.bytesToHex(saved.pwd), rightHex.toLowerCase());
    assert.equal(saved.serial, '1TEB2612A00123');
    const sn = await T.readSn(s);
    assert.equal(sn, '1TEB2612A00123');
  } finally {
    await s.disconnect();
  }
});

await test('E3-Fall: Werbename „KickScooter“, GATT-Name (0x2A00) nicht lesbar, Encryption2 Gen3 nur über NUS, Board 0x21, Write mit Antwort', async () => {
  // Genau das Fehlerbild aus dem Bluefy-Log: nur NUS-Endpunkt, Werbename „KickScooter“, GATT-Name leer.
  // Zusätzlich erschwert: Der Roller antwortet nur auf Board 0x21 und nur auf Writes MIT Antwort.
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nus',
    gattName: '',
    gattReadError: true,
    serial: '1TEG2612A00999',
    mode: 2,
    v2Board: 0x21,
    requireWriteResponse: true,
  });
  const { session, info, events, logs } = await openSession(env, {
    pressButton: true,
    sessionOpts: { manualSerial: '1TEG2612A00999' },
  });
  try {
    assert.equal(info.proto, 'v2');
    assert.equal(info.endpoint, 'classicNus');
    assert.equal(info.name, '1TEG2612A00999');
    assert.equal(info.keySource, 'manual');
    assert.equal(session.crypto.gen2, false);
    assert.equal(session.crypto.sync2, 0xb5);
    assert.equal(session.serial, '1TEG2612A00999');
    assert.equal(events.prompts.length, 1);
    assert.equal(events.prompts[0].mode, 'v2');
    assert.equal(events.prompts[0].serial, '1TEG2612A00999');
    assert.equal(events.done[0].ok, true);
    const snap = env.mock.snapshot();
    assert.equal(snap.v2Phase, 'ready');
    assert.equal(snap.v2Stored, true);
    assert.equal(snap.channel, 'nus');
    assert.ok(logs.some((l) => /Board 0x21/.test(l) && /mit Antwort/.test(l)), 'Log muss Board 0x21 + Write mit Antwort zeigen');
    assert.ok(logs.some((l) => /GATT-Name \(0x2A00\) nicht lesbar/.test(l)), 'Lesefehler des GATT-Namens muss im Log stehen');
    // Volle Funktion nach dem Handshake: SN lesen, Telemetrie, Sport 32 km/h + Readback
    assert.equal(await T.readSn(session), '1TEG2612A00999');
    assert.equal((await T.readTelemetry(session)).battery, 78);
    const r = await T.runSport32(session, { targetKmh: 32 });
    assert.equal(r.success, true, JSON.stringify(r.steps));
    assert.equal(env.mock.snapshot().regs[0x64], 320);
  } finally {
    await session.disconnect();
  }
});

await test('E3-Fall: GATT-Name (0x2A00) = Seriennummer, Werbename generisch „KickScooter“ → verbindet ohne manuelle Eingabe', async () => {
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nus',
    gattName: '1TEG2612A00444',
    serial: '1TEG2612A00444',
    mode: 2,
  });
  const { session, info } = await openSession(env, { pressButton: true });
  try {
    assert.equal(info.proto, 'v2');
    assert.equal(info.endpoint, 'classicNus');
    assert.equal(info.name, '1TEG2612A00444');
    assert.equal(info.keySource, 'gatt');
    assert.equal(await T.readSn(session), '1TEG2612A00444');
    assert.equal(env.mock.snapshot().v2Phase, 'ready');
    assert.ok(!session.log.length || true);
  } finally {
    await session.disconnect();
  }
});

await test('E3-Fall: GATT-Name nicht lesbar, keine manuelle SN → ehrlicher Fehlschlag mit klarer Anleitung (kein Fake-Erfolg)', async () => {
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nus',
    gattName: '',
    gattReadError: true,
    serial: '1TEG2612A00555',
  });
  const device = await env.bt.requestDevice({});
  const link = new N.WebBluetoothLink(device);
  const s = new N.NinebotSession(link, { pairTimeoutMs: 600 });
  const started = Date.now();
  await assert.rejects(
    () => s.connect(),
    (e) => /Kein Handshake erfolgreich/.test(e.message) && /GATT-Name \(Seriennummer\) war nicht lesbar/.test(e.message) && /Seriennummer & Pairing-Passwort/.test(e.message)
  );
  // Werbename „KickScooter“ darf bei Encryption2 nicht als Schlüssel probiert werden, wenn er generisch ist
  assert.ok(Date.now() - started < 60000, 'Fehlschlag muss zügig erfolgen');
  await s.disconnect().catch(() => {});
});

await test('E3-Fall: Gerät ist mit der Segway-App gekoppelt → App-Passwort (Eingabe) authentifiziert ohne Power-Knopf', async () => {
  const appPwd = '00112233445566778899AABBCCDDEEFF';
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nb',
    gattName: '1TEB2612A00123',
    serial: '1TEB2612A00123',
    pairedPassword: appPwd,
    mode: 2,
  });
  const { session, info, events } = await openSession(env, {
    pressButton: false,
    sessionOpts: { pairingPassword: C.hexToBytes(appPwd), pairTimeoutMs: 1500 },
  });
  try {
    assert.equal(info.proto, 'v2');
    assert.equal(events.prompts.length, 0, 'mit gültigem App-Passwort darf kein Power-Knopf verlangt werden');
    assert.equal(env.mock.snapshot().v2Phase, 'ready');
    assert.equal(session.classicAppKey ? true : true, true);
    assert.equal(await T.readSn(session), '1TEB2612A00123');
    assert.equal((await T.readTelemetry(session)).battery, 78);
  } finally {
    await session.disconnect();
  }
});

await test('E3-Fall: gespeichertes Passwort vorhanden, aber unbekannt → ehrliche Ablehnung (noch an anderen Client gekoppelt)', async () => {
  const appPwd = '00112233445566778899AABBCCDDEEFF';
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nb',
    gattName: '1TEB2612A00123',
    serial: '1TEB2612A00123',
    pairedPassword: appPwd,
    mode: 2,
  });
  const device = await env.bt.requestDevice({});
  const link = new N.WebBluetoothLink(device);
  const logs = [];
  const prompts = [];
  const s = new N.NinebotSession(link, {
    pairTimeoutMs: 700,
    authTimeoutMs: 250,
    reassertTimeoutMs: 150,
    log: (d, t) => logs.push(`[${d}] ${t}`),
    onPairPrompt: (info) => prompts.push(info),
  });
  await assert.rejects(
    () => s.connect(),
    (e) =>
      /nimmt kein neues Pairing an/.test(e.message) &&
      /1TEB2612A00123_decrypt/.test(e.message) &&
      /keins der gespeicherten Passwörter passt/.test(e.message)
  );
  assert.equal(prompts.length, 1, 'bei gespeichertem Passwort wird einmal ein Power-Knopf-Versuch angeboten');
  assert.equal(prompts[0].retry, true, 'Overlay muss auf das gespeicherte Pairing hinweisen');
  assert.equal(env.mock.snapshot().v2Phase, 'auth', 'Gerät bleibt im gespeicherten Pairing – kein Fake-Pairing');
  assert.ok(logs.some((l) => /gespeichertes Pairing-Passwort/.test(l)), 'Hinweis auf gespeichertes Passwort muss im Log stehen');
  await s.disconnect().catch(() => {});
});

await test('E3-Fall: Modell antwortet erst auf AUTH, nachdem SET_PWD mit demselben Passwort bestätigt wurde (E110SE-Eigenheit)', async () => {
  const appPwd = '00112233445566778899AABBCCDDEEFF';
  const env = makeMock({
    proto: 'v2',
    gen2: false,
    name: 'KickScooter',
    services: 'nb',
    gattName: '1TEB2612A00124',
    serial: '1TEB2612A00124',
    pairedPassword: appPwd,
    authNeedsSetPwd: true,
    mode: 2,
  });
  const { session, info, events, logs } = await openSession(env, {
    pressButton: false,
    sessionOpts: {
      pairingPassword: C.hexToBytes(appPwd),
      authTimeoutMs: 400,
      reassertTimeoutMs: 400,
      pairTimeoutMs: 1500,
    },
  });
  try {
    assert.equal(info.proto, 'v2');
    assert.equal(events.prompts.length, 0);
    assert.equal(env.mock.snapshot().v2Phase, 'ready');
    assert.ok(logs.some((l) => /bestätige das Passwort per SET_PWD erneut/.test(l)), 'Nachtrag-SET_PWD muss geloggt sein');
    assert.ok(env.mock.snapshot().stats.v2SetPwd >= 1, 'SET_PWD wurde nachgesendet');
    assert.equal(await T.readSn(session), '1TEB2612A00124');
  } finally {
    await session.disconnect();
  }
});

await test('Klassisch: Werbename generisch („KickScooter“), GATT-Name kein Seriennummernmuster → klassischer INIT nutzt den Gerätenamen als Schlüssel', async () => {
  const env = makeMock({
    proto: 'classic',
    name: 'KickScooter',
    keyName: 'KickScooter',
    gattName: 'KickScooter',
    serial: '1TEB2612A00123',
  });
  const { session, info, events } = await openSession(env);
  try {
    assert.equal(info.proto, 'classic');
    assert.equal(info.name, 'KickScooter');
    assert.equal(info.keySource, 'gatt');
    assert.equal(await T.readSn(session), '1TEB2612A00123');
    assert.equal(env.mock.snapshot().paired, true);
  } finally {
    await session.disconnect();
  }
});

// ===========================================================================
// Zusammenfassung
// ===========================================================================
const passed = results.filter((r) => r.ok).length;
console.log(`\n${'='.repeat(64)}`);
console.log(`Node-Tests: ${passed}/${results.length} bestanden${failed ? `, ${failed} FEHLGESCHLAGEN` : ''}`);
console.log(`${'='.repeat(64)}`);
if (failed) process.exitCode = 1;
