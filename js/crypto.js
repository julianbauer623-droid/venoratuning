/**
 * VenoraTuning – Pure-JavaScript Krypto-Primitive
 * AES-128-ECB (Single Block) und SHA-1 ohne externe Bibliotheken.
 *
 * Warum nicht WebCrypto? Die Browser-WebCrypto-API unterstützt kein AES-ECB,
 * das NinebotCrypto und Encryption2 aber zur Schlüsselableitung und Blockverschlüsselung
 * benötigen. Alle Funktionen sind synchron und deterministisch.
 */

// ---------------------------------------------------------------------------
// Byte-Helpers
// ---------------------------------------------------------------------------

export function bytes(...args) {
  const out = new Uint8Array(args.length);
  for (let i = 0; i < args.length; i++) out[i] = args[i] & 0xff;
  return out;
}

export function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function utf8ToBytes(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return new Uint8Array(out);
}

export function asciiToBytes(str, len = null) {
  const out = new Uint8Array(len === null ? str.length : len);
  for (let i = 0; i < out.length; i++) {
    const code = i < str.length ? str.charCodeAt(i) : 0;
    out[i] = code > 127 ? 0x3f : code; // non-ascii -> '?'
  }
  return out;
}

export function bytesToAscii(arr, start = 0, end = arr.length) {
  let s = '';
  for (let i = start; i < end && i < arr.length; i++) {
    const b = arr[i];
    if (b === 0) break;
    s += String.fromCharCode(b);
  }
  return s;
}

export function bytesToHex(arr) {
  let s = '';
  for (let i = 0; i < arr.length; i++) {
    s += arr[i].toString(16).padStart(2, '0');
  }
  return s;
}

export function hexToBytes(hex) {
  const clean = String(hex || '').replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2 !== 0) throw new Error('Hex-String hat ungerade Länge');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function u16le(arr, offset = 0) {
  return (arr[offset] & 0xff) | ((arr[offset + 1] & 0xff) << 8);
}

export function writeU16le(value) {
  const v = value & 0xffff;
  return new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
}

export function u32le(arr, offset = 0) {
  return (
    ((arr[offset] & 0xff) |
      ((arr[offset + 1] & 0xff) << 8) |
      ((arr[offset + 2] & 0xff) << 16) |
      ((arr[offset + 3] & 0xff) << 24)) >>>
    0
  );
}

export function writeU32be(value) {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

export function writeU16be(value) {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
}

export function xorBytes(a, b, size = Math.min(a.length, b.length)) {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (a[i] || 0) ^ (b[i] || 0);
  return out;
}

/** Ninebot-Klassik-Prüfsumme: (~sum(bytes)) & 0xFFFF als 2 Bytes Little-Endian */
export function crc16nb(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  return writeU16le(~sum & 0xffff);
}

/** (arr + 16 Nullbytes)[:16] – exakt wie in den Referenz-Implementierungen */
export function pad16(arr) {
  const out = new Uint8Array(16);
  if (arr) {
    for (let i = 0; i < 16 && i < arr.length; i++) out[i] = arr[i];
  }
  return out;
}

export function randomBytes(n) {
  const out = new Uint8Array(n);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(out);
  } else {
    for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

// ---------------------------------------------------------------------------
// SHA-1 (RFC 3174)
// ---------------------------------------------------------------------------

const sha1H0 = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);

function rotl32(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

export function sha1Bytes(data) {
  const len = data.length;
  const bitLen = len * 8;
  const totalLen = (((len + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(totalLen);
  msg.set(data, 0);
  msg[len] = 0x80;
  // 64-bit Länge in Bits, Big-Endian an den letzten 8 Bytes
  const hi = Math.floor(bitLen / 0x100000000) >>> 0;
  const lo = bitLen >>> 0;
  msg[totalLen - 8] = (hi >>> 24) & 0xff;
  msg[totalLen - 7] = (hi >>> 16) & 0xff;
  msg[totalLen - 6] = (hi >>> 8) & 0xff;
  msg[totalLen - 5] = hi & 0xff;
  msg[totalLen - 4] = (lo >>> 24) & 0xff;
  msg[totalLen - 3] = (lo >>> 16) & 0xff;
  msg[totalLen - 2] = (lo >>> 8) & 0xff;
  msg[totalLen - 1] = lo & 0xff;

  const H = new Uint32Array(sha1H0);
  const W = new Uint32Array(80);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      W[i] = ((msg[j] << 24) | (msg[j + 1] << 16) | (msg[j + 2] << 8) | msg[j + 3]) >>> 0;
    }
    for (let i = 16; i < 80; i++) {
      W[i] = rotl32(W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16], 1);
    }

    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4];

    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl32(a, 5) + (f >>> 0) + e + k + W[i]) >>> 0;
      e = d;
      d = c;
      c = rotl32(b, 30);
      b = a;
      a = temp;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
  }

  const out = new Uint8Array(20);
  for (let i = 0; i < 5; i++) {
    out[i * 4] = (H[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
    out[i * 4 + 3] = H[i] & 0xff;
  }
  return out;
}

/**
 * Schlüsselableitung von NinebotCrypto (Classic):
 * SHA1( key1[:16] gepaddet + key2[:16] gepaddet )[:16]
 */
/** Klassisch (nbcrypto.py calc_sha1_key): SHA1(pad16(b1) || b2)[:16] – b2 ohne Padding */
export function calcSha1Key(key1, key2) {
  const b1 = key1 || new Uint8Array(0);
  const b2 = key2 || new Uint8Array(0);
  return sha1Bytes(concatBytes(pad16(b1), b2)).slice(0, 16);
}

/** Encryption2 (derive_key): SHA1(pad16(key1) || pad16(key2))[:16] – beide Keys auf 16 gepaddet */
export function deriveKeyPadded(key1, key2) {
  const b1 = pad16(key1 || new Uint8Array(0));
  const b2 = pad16(key2 && key2.length ? key2 : new Uint8Array(0));
  return sha1Bytes(concatBytes(b1, b2)).slice(0, 16);
}

// ---------------------------------------------------------------------------
// SHA-256 (FIPS 180-4) – für Encryption2 Passwort-Ableitung
// ---------------------------------------------------------------------------

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

export function sha256Bytes(data) {
  const len = data.length;
  const bitLen = len * 8;
  const totalLen = (((len + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(totalLen);
  msg.set(data, 0);
  msg[len] = 0x80;
  const hi = Math.floor(bitLen / 0x100000000) >>> 0;
  const lo = bitLen >>> 0;
  msg[totalLen - 8] = (hi >>> 24) & 0xff;
  msg[totalLen - 7] = (hi >>> 16) & 0xff;
  msg[totalLen - 6] = (hi >>> 8) & 0xff;
  msg[totalLen - 5] = hi & 0xff;
  msg[totalLen - 4] = (lo >>> 24) & 0xff;
  msg[totalLen - 3] = (lo >>> 16) & 0xff;
  msg[totalLen - 2] = (lo >>> 8) & 0xff;
  msg[totalLen - 1] = lo & 0xff;

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      W[i] = ((msg[j] << 24) | (msg[j + 1] << 16) | (msg[j + 2] << 8) | msg[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr32(W[i - 15], 7) ^ rotr32(W[i - 15], 18) ^ (W[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr32(W[i - 2], 17) ^ rotr32(W[i - 2], 19) ^ (W[i - 2] >>> 10)) >>> 0;
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (H[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
    out[i * 4 + 3] = H[i] & 0xff;
  }
  return out;
}

// ---------------------------------------------------------------------------
// AES-128 (FIPS-197) – Blockverschlüsselung mit T-Tabellen
// ---------------------------------------------------------------------------

const SBOX = new Uint8Array(256);
const RCON = new Uint8Array(11);
const Te0 = new Uint32Array(256);
const Te1 = new Uint32Array(256);
const Te2 = new Uint32Array(256);
const Te3 = new Uint32Array(256);

(function initAesTables() {
  // GF(2^8) Inversion + Affine Transformation
  const exp = new Uint8Array(512);
  const log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    // x = x * 3 in GF(2^8)
    x ^= (x << 1) ^ (x & 0x80 ? 0x1b : 0);
    x &= 0xff;
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];

  SBOX[0] = 0x63;
  for (let i = 1; i < 256; i++) {
    const inv = exp[255 - log[i]];
    const s =
      inv ^
      ((inv << 1) | (inv >>> 7)) ^
      ((inv << 2) | (inv >>> 6)) ^
      ((inv << 3) | (inv >>> 5)) ^
      ((inv << 4) | (inv >>> 4)) ^
      0x63;
    SBOX[i] = s & 0xff;
  }

  for (let i = 0; i < 256; i++) {
    const s = SBOX[i];
    const s2 = xtime(s);
    const s3 = s2 ^ s;
    Te0[i] = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
    Te1[i] = ((s3 << 24) | (s2 << 16) | (s << 8) | s) >>> 0;
    Te2[i] = ((s << 24) | (s3 << 16) | (s2 << 8) | s) >>> 0;
    Te3[i] = ((s << 24) | (s << 16) | (s3 << 8) | s2) >>> 0;
  }

  RCON[1] = 0x01;
  for (let i = 2; i <= 10; i++) RCON[i] = xtime(RCON[i - 1]);
})();

function xtime(a) {
  return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
}

/** Berechnet den 176-Byte erweiterten Rundenschlüssel für einen 16-Byte AES-128 Key */
export function aesExpandKey(key16) {
  if (key16.length !== 16) throw new Error('AES-128 benötigt einen 16-Byte Schlüssel');
  const w = new Uint8Array(176);
  w.set(key16, 0);
  let bytesGen = 16;
  let rconIter = 1;
  const temp = new Uint8Array(4);

  while (bytesGen < 176) {
    temp[0] = w[bytesGen - 4];
    temp[1] = w[bytesGen - 3];
    temp[2] = w[bytesGen - 2];
    temp[3] = w[bytesGen - 1];

    if (bytesGen % 16 === 0) {
      // RotWord + SubWord + Rcon
      const t0 = temp[0];
      temp[0] = SBOX[temp[1]] ^ RCON[rconIter++];
      temp[1] = SBOX[temp[2]];
      temp[2] = SBOX[temp[3]];
      temp[3] = SBOX[t0];
    }

    for (let i = 0; i < 4; i++) {
      w[bytesGen] = w[bytesGen - 16] ^ temp[i];
      bytesGen++;
    }
  }
  return w;
}

/**
 * Verschlüsselt genau einen 16-Byte Block mit AES-128-ECB.
 */
export function aesEncryptBlock(keyOrExpanded, block16) {
  if (block16.length !== 16) throw new Error('AES-Block muss 16 Bytes lang sein');
  const rk = keyOrExpanded.length === 176 ? keyOrExpanded : aesExpandKey(keyOrExpanded);

  // Initial AddRoundKey (Spaltenmajorität: state[r][c] = block[4*c + r])
  let s0 = (block16[0] << 24) | (block16[1] << 16) | (block16[2] << 8) | block16[3];
  let s1 = (block16[4] << 24) | (block16[5] << 16) | (block16[6] << 8) | block16[7];
  let s2 = (block16[8] << 24) | (block16[9] << 16) | (block16[10] << 8) | block16[11];
  let s3 = (block16[12] << 24) | (block16[13] << 16) | (block16[14] << 8) | block16[15];

  function rkWord(off, col) {
    const i = off + col * 4;
    return ((rk[i] << 24) | (rk[i + 1] << 16) | (rk[i + 2] << 8) | rk[i + 3]) >>> 0;
  }

  s0 = (s0 ^ rkWord(0, 0)) >>> 0;
  s1 = (s1 ^ rkWord(0, 1)) >>> 0;
  s2 = (s2 ^ rkWord(0, 2)) >>> 0;
  s3 = (s3 ^ rkWord(0, 3)) >>> 0;

  let off = 16;
  for (let round = 1; round < 10; round++, off += 16) {
    const t0 = (Te0[s0 >>> 24] ^ Te1[(s1 >>> 16) & 0xff] ^ Te2[(s2 >>> 8) & 0xff] ^ Te3[s3 & 0xff] ^ rkWord(off, 0)) >>> 0;
    const t1 = (Te0[s1 >>> 24] ^ Te1[(s2 >>> 16) & 0xff] ^ Te2[(s3 >>> 8) & 0xff] ^ Te3[s0 & 0xff] ^ rkWord(off, 1)) >>> 0;
    const t2 = (Te0[s2 >>> 24] ^ Te1[(s3 >>> 16) & 0xff] ^ Te2[(s0 >>> 8) & 0xff] ^ Te3[s1 & 0xff] ^ rkWord(off, 2)) >>> 0;
    const t3 = (Te0[s3 >>> 24] ^ Te1[(s0 >>> 16) & 0xff] ^ Te2[(s1 >>> 8) & 0xff] ^ Te3[s2 & 0xff] ^ rkWord(off, 3)) >>> 0;
    s0 = t0; s1 = t1; s2 = t2; s3 = t3;
  }

  // Letzte Runde ohne MixColumns
  const out = new Uint8Array(16);
  const last = 160;
  const words = [
    ((SBOX[s0 >>> 24] << 24) | (SBOX[(s1 >>> 16) & 0xff] << 16) | (SBOX[(s2 >>> 8) & 0xff] << 8) | SBOX[s3 & 0xff]) ^ rkWord(last, 0),
    ((SBOX[s1 >>> 24] << 24) | (SBOX[(s2 >>> 16) & 0xff] << 16) | (SBOX[(s3 >>> 8) & 0xff] << 8) | SBOX[s0 & 0xff]) ^ rkWord(last, 1),
    ((SBOX[s2 >>> 24] << 24) | (SBOX[(s3 >>> 16) & 0xff] << 16) | (SBOX[(s0 >>> 8) & 0xff] << 8) | SBOX[s1 & 0xff]) ^ rkWord(last, 2),
    ((SBOX[s3 >>> 24] << 24) | (SBOX[(s0 >>> 16) & 0xff] << 16) | (SBOX[(s1 >>> 8) & 0xff] << 8) | SBOX[s2 & 0xff]) ^ rkWord(last, 3),
  ];
  for (let i = 0; i < 4; i++) {
    const w = words[i] >>> 0;
    out[i * 4] = (w >>> 24) & 0xff;
    out[i * 4 + 1] = (w >>> 16) & 0xff;
    out[i * 4 + 2] = (w >>> 8) & 0xff;
    out[i * 4 + 3] = w & 0xff;
  }
  return out;
}

/** Ciphertext-Block-Klasse für wiederholte Nutzung desselben Session-Keys (schneller) */
export class Aes128 {
  constructor(key16) {
    this.roundKeys = aesExpandKey(key16);
  }
  encryptBlock(block16) {
    return aesEncryptBlock(this.roundKeys, block16);
  }
}
