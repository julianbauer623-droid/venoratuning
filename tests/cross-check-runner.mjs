import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { hexToBytes, bytesToHex, calcSha1Key, sha256Bytes, utf8ToBytes } = await import(
  pathToFileURL(path.join(root, 'js', 'crypto.js')).href
);
const { NbCryptoClassic, NbCryptoV2, generatePassword } = await import(
  pathToFileURL(path.join(root, 'js', 'protocol.js')).href
);

const vecPath = process.argv[2];
const vec = JSON.parse(fs.readFileSync(vecPath, 'utf8'));

let checks = 0;

// 1. Key derivation
for (const t of vec.sha1Key) {
  const got = bytesToHex(calcSha1Key(hexToBytes(t.k1), hexToBytes(t.k2)));
  assert.equal(got, t.out, `calcSha1Key failed for k1=${t.k1} k2=${t.k2}`);
  checks++;
}
console.log(`OK calcSha1Key: ${vec.sha1Key.length} Vektoren identisch`);

// 2. Classic: Python -> JS entschluesseln
for (const c of vec.classic) {
  const cryptoObj = new NbCryptoClassic(c.name);
  cryptoObj.setBleData(hexToBytes(c.bleKey));
  if (c.appKey) cryptoObj.setAppData(hexToBytes(c.appKey));
  let expectedIt = c.startIt;
  for (const s of c.steps) {
    const wire = hexToBytes(s.wire);
    const expectedPlain = hexToBytes(s.plain);
    const dec = cryptoObj.decrypt(wire);
    assert.ok(dec, `Classic decrypt returned null (phase=${c.phase}, startIt=${c.startIt}, expectedIt=${expectedIt})`);
    assert.equal(bytesToHex(dec.plain), bytesToHex(expectedPlain), 'Classic plain mismatch');
    assert.equal(dec.counter, expectedIt, `Classic counter mismatch: got ${dec.counter}, expected ${expectedIt}`);
    expectedIt = expectedIt === 0 ? 0 : (expectedIt + 1) >>> 0;
    checks++;
  }
}
console.log('OK NbCryptoClassic (Python -> JS): non-SN, SN & Session-Key Phasen bestanden');

// 3. Classic JS -> Python (deterministisch rekonstruierbare Klartexte)
{
  const k = vec.classicJsToPy;
  const c = new NbCryptoClassic(k.name);
  c.setBleData(hexToBytes(k.bleKey));
  c.it = 1;
  c.setAppData(hexToBytes(k.appKey));
  c.it = k.startCounter;
  const frames = [];
  for (let i = 0; i < k.count; i++) {
    const n = (i * 13) % 45;
    const payload = new Uint8Array(n);
    for (let j = 0; j < n; j++) payload[j] = (j * 7 + i * 11) & 0xff;
    const plain = new Uint8Array(7 + n);
    plain[0] = 0x5a; plain[1] = 0xa5; plain[2] = n; plain[3] = 0x3d; plain[4] = 0x20; plain[5] = 0x01; plain[6] = 0x10;
    plain.set(payload, 7);
    frames.push(bytesToHex(c.encrypt(plain)));
  }
  globalThis.__jsClassicOut = { name: k.name, bleKey: k.bleKey, appKey: k.appKey, frames };
}

// 4. Encryption2 V2 (Python -> JS)
for (const c of vec.v2) {
  const v = new NbCryptoV2({ gen2: c.gen2 });
  v.setKey(hexToBytes(c.k1), c.k2 ? hexToBytes(c.k2) : null);
  v.setAuthParam(hexToBytes(c.auth));
  if (c.snMode) v.startSn();
  const txBefore = v.counter;
  for (const s of c.steps) {
    const wire = hexToBytes(s.wire);
    const expectedPlain = hexToBytes(s.plain);
    const dec = v.decrypt(wire);
    assert.ok(dec, 'V2 decrypt returned null');
    assert.equal(dec.rc, 0, `V2 MAC/CSUM invalid (rc=${dec.rc})`);
    assert.equal(bytesToHex(dec.plain), bytesToHex(expectedPlain), 'V2 plaintext mismatch');
    checks++;
  }
  assert.equal(v.counter, txBefore, 'V2 RX darf TX-Zähler nicht veraendern');
}
console.log('OK NbCryptoV2 (Python -> JS): Gen2/Gen3, non-SN und SN-Modus bestanden');

// 5. V2 JS -> Python
{
  const outPacks = [];
  for (const gen2 of [true, false]) {
    for (const snMode of [false, true]) {
      const k1 = utf8ToBytes('E3PRO_TEST12');
      const k2 = snMode ? hexToBytes('112233445566778899AABBCCDDEEFF00') : gen2 ? hexToBytes('97CFB802844143DE56002B3B34780A5D') : null;
      const auth = snMode ? hexToBytes('112233445566778899AABBCCDDEEFF00') : new Uint8Array(16);
      const v = new NbCryptoV2({ gen2 });
      v.setKey(k1, k2);
      v.setAuthParam(auth);
      if (snMode) v.startSn();
      const wires = [];
      for (let i = 0; i < 25; i++) {
        const n = (i * 9) % 48;
        const payload = new Uint8Array(n);
        for (let j = 0; j < n; j++) payload[j] = (i * 3 + j * 29) & 0xff;
        const f = new Uint8Array(7 + n);
        f[0] = 0x5a;
        f[1] = gen2 ? 0xa5 : 0xb5;
        f[2] = n;
        f[3] = 0x3e;
        f[4] = 0x21;
        f[5] = 0x03;
        f[6] = 0x64;
        f.set(payload, 7);
        wires.push(bytesToHex(v.encrypt(f)));
      }
      outPacks.push({ gen2, snMode, k1: bytesToHex(k1), k2: k2 ? bytesToHex(k2) : null, auth: bytesToHex(auth), wires });
      checks += 25;
    }
  }
  globalThis.__jsV2Out = outPacks;
}

// 6. Passwort-Ableitung
for (const p of vec.password) {
  const got = bytesToHex(generatePassword(hexToBytes(p.auth), p.timeMs));
  assert.equal(got, p.out, `generatePassword mismatch for t=${p.timeMs}`);
  checks++;
}
console.log(`OK generatePassword: ${vec.password.length} Vektoren identisch`);

// SHA-256 NIST
assert.equal(
  bytesToHex(sha256Bytes(utf8ToBytes('abc'))),
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
);

const outFile = vecPath + '.out.json';
fs.writeFileSync(
  outFile,
  JSON.stringify({ jsClassic: globalThis.__jsClassicOut, jsV2: globalThis.__jsV2Out })
);
console.log(`GESAMT: ${checks} JS-Vektorpruefungen erfolgreich.`);
