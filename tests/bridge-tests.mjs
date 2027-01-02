#!/usr/bin/env node
/**
 * Tests für die native iOS-Brücke (ios/VenoraTuning/bridge.js):
 * Die JS-Brücke wird in einer Sandbox mit minimalem DOM ausgeführt; ein Fake-Native-Handler
 * ("venoraBLE") beantwortet die Aufrufe wie Swift es tut. Geprüft werden:
 *  - Geräteauswahl (Scan-Events, Picker-Buttons, Abbrechen, Scan-Fehler)
 *  - GATT-Objekte (connect, Services/Characteristics, Lesen, Schreiben, Notifications, Trennen)
 *  - Ereignis-Weiterleitung (characteristicvaluechanged, gattserverdisconnected, Fehler)
 *  - Synchronität: ios/VenoraTuning/bridge.js = ios/web/bridge.js = GeneratedBridgeScript.m
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_PATH = path.join(ROOT, 'ios', 'VenoraTuning', 'bridge.js');
const bridgeSrc = fs.readFileSync(BRIDGE_PATH, 'utf8');

// ---------------------------------------------------------------------------
// Minimale DOM-Attrappe (nur was bridge.js für den Auswahl-Dialog nutzt)
// ---------------------------------------------------------------------------

function makeDom() {
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attrs: {},
      listeners: {},
      type: '',
      _text: '',
      get textContent() {
        return this._text;
      },
      set textContent(v) {
        this._text = String(v);
        if (this._text === '') {
          for (const c of this.children) c.parentNode = null;
          this.children = [];
        }
      },
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      appendChild(c) {
        c.parentNode = this;
        this.children.push(c);
        return c;
      },
      removeChild(c) {
        const i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener(type, fn) {
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      },
      click() {
        for (const fn of this.listeners.click || []) fn({ target: this });
      },
    };
    return el;
  };
  const body = makeEl('body');
  const document = { body, documentElement: body, createElement: makeEl };
  return { document, body };
}

function walk(node, out = []) {
  out.push(node);
  for (const c of node.children || []) walk(c, out);
  return out;
}

function buttons(root) {
  return walk(root).filter((n) => n.tagName === 'BUTTON');
}

function b64(u8) {
  return Buffer.from(u8).toString('base64');
}

/** Objekte aus der vm-Sandbox in die Test-Realm kopieren (für deepEqual). */
function plain(x) {
  return JSON.parse(JSON.stringify(x));
}

// ---------------------------------------------------------------------------
// Sandbox + Fake-Native
// ---------------------------------------------------------------------------

function setup({ handler } = {}) {
  const dom = makeDom();
  const calls = [];
  let connected = false;
  const servicesFixture = [
    {
      uuid: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
      characteristics: [
        {
          uuid: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
          properties: { write: true, writeWithoutResponse: true },
        },
        {
          uuid: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
          properties: { notify: true, read: true },
        },
      ],
    },
  ];

  const defaultHandler = async (msg) => {
    const p = msg.params || {};
    switch (msg.method) {
      case 'startScan':
        return { ok: true, result: { scanning: true } };
      case 'stopScan':
        return { ok: true };
      case 'connect':
        connected = true;
        return { ok: true, result: { services: servicesFixture } };
      case 'disconnect':
        connected = false;
        return { ok: true, result: { disconnected: true } };
      case 'read':
        return { ok: true, result: { data: p.characteristic.startsWith('6e400003') ? b64([0x2a, 0x25]) : b64([0x31, 0x54, 0x45, 0x42]) } };
      case 'write':
        return { ok: true, result: { written: true } };
      case 'notify':
        return { ok: true, result: { notifying: Boolean(p.enabled) } };
      default:
        return { ok: false, error: { message: 'unbekannt', name: 'NotSupportedError' } };
    }
  };

  const native = {
    postMessage(msg) {
      calls.push(msg);
      return Promise.resolve()
        .then(() => (handler ? handler(msg) : undefined))
        .then((res) => (res === undefined ? defaultHandler(msg) : res));
    },
  };

  const window = { webkit: { messageHandlers: { venoraBLE: native } } };
  const sandbox = {
    window,
    document: dom.document,
    atob: (s) => Buffer.from(s, 'base64').toString('latin1'),
    btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
    console,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Map,
    Promise,
    Error,
    String,
    Object,
    Array,
    Boolean,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bridgeSrc, sandbox, { filename: 'bridge.js' });

  return {
    window,
    dom,
    calls,
    native,
    bt: window.__VENORA_BLUETOOTH__,
    emit: (ev) => window.__VENORA_BLE_EVENT__(ev),
    lastCall: (method) => [...calls].reverse().find((c) => c.method === method),
    callsOf: (method) => calls.filter((c) => c.method === method),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}`);
    console.log(`    ${(e && e.stack) || e}`);
  }
}

console.log('\n[Bridge] Native iOS-Brücke (bridge.js)');

await test('installiert window.__VENORA_BLUETOOTH__ mit requestDevice', () => {
  const env = setup();
  assert.equal(typeof env.bt.requestDevice, 'function');
  assert.equal(typeof env.window.__VENORA_BLE_EVENT__, 'function');
  assert.equal(env.calls.length, 0, 'keine nativen Aufrufe beim Laden');
});

await test('Geräteauswahl: Scan startet, Liste erscheint, Tippen liefert Gerät, stopScan', async () => {
  const env = setup();
  const p = env.bt.requestDevice({ acceptAllDevices: true, optionalServices: ['6e400001-b5a3-f393-e0a9-e50e24dcca9e'] });
  await tick();
  assert.equal(env.callsOf('startScan').length, 1);
  assert.deepEqual(plain(env.callsOf('startScan')[0].params), { services: ['6e400001-b5a3-f393-e0a9-e50e24dcca9e'] });
  const btnsEmpty = buttons(env.dom.body);
  assert.equal(btnsEmpty.length, 1, 'nur Abbrechen, noch keine Geräte');
  assert.equal(btnsEmpty[0].textContent, 'Abbrechen');

  env.emit({ type: 'scan', devices: [{ id: 'ID-1', name: 'KickScooter', rssi: -52 }] });
  const btns = buttons(env.dom.body);
  assert.equal(btns.length, 2, 'Abbrechen + KickScooter');
  const row = btns.find((b) => b.textContent !== 'Abbrechen');
  assert.ok(walk(row).some((n) => n.textContent === 'KickScooter'), 'Gerätename sichtbar');
  assert.ok(walk(row).some((n) => n.textContent.includes('-52 dBm')), 'RSSI sichtbar');

  row.click();
  const dev = await p;
  await tick();
  assert.equal(dev.id, 'ID-1');
  assert.equal(dev.name, 'KickScooter');
  assert.equal(env.callsOf('stopScan').length, 1);
  assert.equal(buttons(env.dom.body).length, 0, 'Overlay geschlossen');
});

await test('Geräteauswahl: Abbrechen lehnt mit NotFoundError ab und stoppt den Scan', async () => {
  const env = setup();
  const p = env.bt.requestDevice({});
  await tick();
  buttons(env.dom.body)[0].click();
  await assert.rejects(p, (e) => e.name === 'NotFoundError' && /abgebrochen/i.test(e.message));
  await tick();
  assert.equal(env.callsOf('stopScan').length, 1);
  assert.equal(env.calls.length, 2, 'startScan + stopScan');
});

await test('Geräteauswahl: Scanfehler (Bluetooth aus) → Ablehnung mit originaler Meldung, Overlay zu', async () => {
  const env = setup({
    handler: async (msg) => {
      if (msg.method === 'startScan') return { ok: false, error: { message: 'Bluetooth ist ausgeschaltet.', name: 'NotAllowedError' } };
      return { ok: true };
    },
  });
  await assert.rejects(env.bt.requestDevice({}), (e) => e.name === 'NotAllowedError' && /ausgeschaltet/.test(e.message));
  await tick();
  assert.equal(buttons(env.dom.body).length, 0);
});

await test('Zweite Suche während laufender Suche → InvalidStateError', async () => {
  const env = setup();
  const p = env.bt.requestDevice({});
  await tick();
  await assert.rejects(env.bt.requestDevice({}), (e) => e.name === 'InvalidStateError');
  buttons(env.dom.body)[0].click();
  await assert.rejects(p);
});

await test('GATT: connect liefert Services/Characteristics mit Properties', async () => {
  const env = setup();
  const p = env.bt.requestDevice({ acceptAllDevices: true, optionalServices: ['6e400001-b5a3-f393-e0a9-e50e24dcca9e'] });
  await tick();
  env.emit({ type: 'scan', devices: [{ id: 'ID-1', name: 'KickScooter' }] });
  buttons(env.dom.body).find((b) => b.textContent !== 'Abbrechen').click();
  const dev = await p;
  assert.equal(dev.gatt.connected, false);

  await dev.gatt.connect();
  assert.equal(dev.gatt.connected, true);
  const conn = env.lastCall('connect');
  assert.equal(conn.params.id, 'ID-1');
  assert.deepEqual(plain(conn.params.services), ['6e400001-b5a3-f393-e0a9-e50e24dcca9e']);

  const svcs = await dev.gatt.getPrimaryServices();
  assert.equal(svcs.length, 1);
  assert.equal(svcs[0].uuid, '6e400001-b5a3-f393-e0a9-e50e24dcca9e');
  const svc = await dev.gatt.getPrimaryService('6E400001-B5A3-F393-E0A9-E50E24DCCA9E');
  assert.equal(svc, svcs[0], 'Groß-/Kleinschreibung der UUID egal');
  const chars = await svc.getCharacteristics();
  assert.equal(chars.length, 2);
  const chW = await svc.getCharacteristic('6e400002-b5a3-f393-e0a9-e50e24dcca9e');
  const chN = await svc.getCharacteristic('6e400003-b5a3-f393-e0a9-e50e24dcca9e');
  assert.equal(chW.properties.writeWithoutResponse, true);
  assert.equal(chW.properties.notify, undefined);
  assert.equal(chN.properties.notify, true);
  assert.equal(chN.properties.read, true);
  await assert.rejects(svc.getCharacteristic('0000ffff-0000-1000-8000-00805f9b34fb'), (e) => e.name === 'NotFoundError');
  await assert.rejects(dev.gatt.getPrimaryService('0000ffff-0000-1000-8000-00805f9b34fb'), (e) => e.name === 'NotFoundError');
});

async function connectedEnv(opts = {}) {
  const env = setup(opts);
  const p = env.bt.requestDevice({});
  await tick();
  env.emit({ type: 'scan', devices: [{ id: 'DEV-A', name: 'E3P 4821' }] });
  buttons(env.dom.body).find((b) => b.textContent !== 'Abbrechen').click();
  const dev = await p;
  await dev.gatt.connect();
  const svc = await dev.gatt.getPrimaryService('6e400001-b5a3-f393-e0a9-e50e24dcca9e');
  const chW = await svc.getCharacteristic('6e400002-b5a3-f393-e0a9-e50e24dcca9e');
  const chN = await svc.getCharacteristic('6e400003-b5a3-f393-e0a9-e50e24dcca9e');
  return { env, dev, svc, chW, chN };
}

await test('readValue liefert DataView, setzt characteristic.value und sendet UUIDs kleingeschrieben', async () => {
  const { env, chW, chN } = await connectedEnv();
  const dv = await chN.readValue();
  assert.equal(typeof dv.getUint8, 'function', 'DataView-API vorhanden');
  assert.equal(dv.byteLength, 2);
  assert.deepEqual([...new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)], [0x2a, 0x25]);
  assert.equal(chN.value, dv);
  const call = env.lastCall('read');
  assert.deepEqual(plain(call.params), {
    id: 'DEV-A',
    service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
    characteristic: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
  });
  await chW.readValue();
  assert.deepEqual([...new Uint8Array(chW.value.buffer)], [0x31, 0x54, 0x45, 0x42]);
});

await test('writeValueWithoutResponse / WithResponse / writeValue senden Base64 + withResponse', async () => {
  const { env, chW } = await connectedEnv();
  const frame = new Uint8Array([0x5a, 0xa5, 0x00, 0x68]);
  await chW.writeValueWithoutResponse(frame);
  let call = env.lastCall('write');
  assert.equal(call.params.withResponse, false);
  assert.equal(call.params.data, 'WqUAaA==');
  assert.equal(call.params.id, 'DEV-A');
  assert.equal(call.params.service, '6e400001-b5a3-f393-e0a9-e50e24dcca9e');
  assert.equal(call.params.characteristic, '6e400002-b5a3-f393-e0a9-e50e24dcca9e');

  await chW.writeValueWithResponse(frame);
  call = env.lastCall('write');
  assert.equal(call.params.withResponse, true);

  await chW.writeValue(frame.buffer);
  call = env.lastCall('write');
  assert.equal(call.params.withResponse, true, 'writeValue = mit Antwort');
  assert.equal(call.params.data, 'WqUAaA==');
  await assert.rejects(chW.writeValue({ nope: true }), (e) => e.name === 'TypeError');
});

await test('Notifications: start → notify(enabled), value-Events → characteristicvaluechanged mit neuen Daten', async () => {
  const { env, chN } = await connectedEnv();
  const events = [];
  chN.addEventListener('characteristicvaluechanged', (ev) => {
    events.push({ target: ev.target, bytes: [...new Uint8Array(ev.target.value.buffer, ev.target.value.byteOffset, ev.target.value.byteLength)] });
  });
  assert.equal(chN._notifying, false);
  const ret = await chN.startNotifications();
  assert.equal(ret, chN);
  assert.equal(chN._notifying, true);
  assert.deepEqual(plain(env.lastCall('notify').params), {
    id: 'DEV-A',
    service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
    characteristic: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
    enabled: true,
  });

  env.emit({ type: 'value', id: 'DEV-A', service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', characteristic: '6E400003-B5A3-F393-E0A9-E50E24DCCA9E', data: b64([1, 2, 3]) });
  env.emit({ type: 'value', id: 'DEV-A', service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', characteristic: '6e400003-b5a3-f393-e0a9-e50e24dcca9e', data: b64([9, 8]) });
  assert.deepEqual(events, [
    { target: chN, bytes: [1, 2, 3] },
    { target: chN, bytes: [9, 8] },
  ]);
  // Events für unbekannte Characteristics werden ignoriert (kein Absturz)
  env.emit({ type: 'value', id: 'DEV-X', service: 'x', characteristic: 'y', data: '' });
  assert.equal(events.length, 2);

  await chN.stopNotifications();
  assert.equal(chN._notifying, false);
  assert.equal(env.lastCall('notify').params.enabled, false);
  env.emit({ type: 'value', id: 'DEV-A', service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', characteristic: '6e400003-b5a3-f393-e0a9-e50e24dcca9e', data: b64([7]) });
  assert.equal(events.length, 3, 'auch nach stopNotifications liefert die Brücke noch, wenn iOS noch sendet (Aufrufer filtert)');
});

await test('Unerwartete Trennung → gattserverdisconnected; eigenes disconnect() löst es NICHT aus', async () => {
  const first = await connectedEnv();
  let fired = 0;
  first.dev.addEventListener('gattserverdisconnected', () => fired++);
  first.dev.gatt.disconnect();
  assert.equal(first.dev.gatt.connected, false);
  await tick();
  assert.equal(first.env.lastCall('disconnect').params.id, 'DEV-A');
  assert.equal(fired, 0, 'bewusste Trennung ist kein gattserverdisconnected');

  // iOS meldet Trennung eines anderen Geräts → kein Event für dieses Gerät
  const second = await connectedEnv();
  let fired2 = 0;
  second.dev.addEventListener('gattserverdisconnected', () => fired2++);
  second.env.emit({ type: 'disconnected', id: 'ANDERES-GERÄT' });
  assert.equal(fired2, 0);
  assert.equal(second.dev.gatt.connected, true);
  second.env.emit({ type: 'disconnected', id: 'DEV-A' });
  assert.equal(fired2, 1);
  assert.equal(second.dev.gatt.connected, false);
  // Doppelte Meldung → kein zweites Event
  second.env.emit({ type: 'disconnected', id: 'DEV-A' });
  assert.equal(fired2, 1);
});

await test('Native Fehler werden als Error mit name + message weitergegeben', async () => {
  const { env, chN } = await connectedEnv({
    handler: async (msg) => {
      if (msg.method === 'read') return { ok: false, error: { message: 'Characteristic 0x2A00 nicht gefunden', name: 'NotSupportedError' } };
      if (msg.method === 'notify') return { ok: false, error: { message: 'Notify nicht möglich', name: 'NotSupportedError' } };
      return undefined; // Standardverhalten
    },
  });
  await assert.rejects(chN.readValue(), (e) => e.name === 'NotSupportedError' && /0x2A00/.test(e.message));
  await assert.rejects(chN.startNotifications(), (e) => e.name === 'NotSupportedError' && /Notify/.test(e.message));
  assert.equal(chN._notifying, false);
  // stopNotifications ohne vorheriges start ist ein No-op
  await chN.stopNotifications();
  assert.equal(env.callsOf('notify').length, 1, 'nur der fehlgeschlagene start-Aufruf');
});

await test('Keychain-Speicher: storageSet/storageGet/storageList für Pairing-Passwörter', async () => {
  const store = new Map();
  const env = setup({
    handler: async (msg) => {
      const p = msg.params || {};
      if (msg.method === 'storageSet') {
        if (p.remove) store.delete(p.key);
        else store.set(p.key, p.value);
        return { ok: true, result: { saved: true } };
      }
      if (msg.method === 'storageGet') {
        return { ok: true, result: { value: store.has(p.key) ? store.get(p.key) : null } };
      }
      if (msg.method === 'storageList') {
        const items = {};
        for (const [k, v] of store) if (k.startsWith(p.prefix || '')) items[k] = v;
        return { ok: true, result: { items } };
      }
      return undefined;
    },
  });
  assert.equal(await env.bt.storageGet('v2.ABC'), null);
  await env.bt.storageSet('v2.ABC', 'AABBCCDDEEFF00112233445566778899');
  await env.bt.storageSet('v2.sn.1TEB2612A00123', '00112233445566778899AABBCCDDEEFF');
  await env.bt.storageSet('anderer', 'x');
  assert.equal(await env.bt.storageGet('v2.ABC'), 'AABBCCDDEEFF00112233445566778899');
  const items = await env.bt.storageList('v2.');
  assert.deepEqual(Object.keys(items).sort(), ['v2.ABC', 'v2.sn.1TEB2612A00123']);
  await env.bt.storageSet('v2.ABC', null);
  assert.equal(await env.bt.storageGet('v2.ABC'), null);
});

await test('Leere/fehlende Antwort → Fehler statt Absturz', async () => {
  const env = setup({ handler: async () => null });
  const p = env.bt.requestDevice({});
  await assert.rejects(p, /Keine Antwort/);
});

await test('Synchronität: GeneratedBridgeScript.{h,m} entspricht ios/VenoraTuning/bridge.js', () => {
  const dir = path.join(ROOT, 'ios', 'VenoraTuning');
  const header = fs.readFileSync(path.join(dir, 'GeneratedBridgeScript.h'), 'utf8');
  assert.ok(header.includes('extern NSString * const VTBridgeScriptSource;'), 'Header deklariert VTBridgeScriptSource');
  const gen = fs.readFileSync(path.join(dir, 'GeneratedBridgeScript.m'), 'utf8');
  const literals = [...gen.matchAll(/^\s*@"((?:[^"\\]|\\.)*)"[,;]?$/gm)].map((m) => JSON.parse(`"${m[1]}"`));
  assert.ok(literals.length > 20, 'ObjC-Stringliterale gefunden');
  const embedded = literals.join('');
  assert.equal(embedded, bridgeSrc.replace(/^\n+/, ''), 'GeneratedBridgeScript.m ist nicht aktuell (python ios/gen_bridge.py ausführen)');
  assert.ok(gen.includes('NSString * const VTBridgeScriptSource ='), 'Definition vorhanden');
});

console.log(`\nBridge-Tests: ${passed}/${passed + failed} bestanden${failed ? `, ${failed} FEHLGESCHLAGEN` : ''}`);
process.exit(failed ? 1 : 0);
