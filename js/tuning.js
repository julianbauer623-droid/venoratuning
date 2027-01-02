/**
 * VenoraTuning – E3 / E3 Pro Tuning-Abläufe (protokollunabhängig über NinebotSession)
 *
 * Jede Aktion liefert detaillierte Schritte und verifiziert Schreibvorgänge
 * ausschließlich über echte Readbacks. Es wird niemals Erfolg gemeldet, wenn
 * der Roller einen Wert nicht bestätigt.
 */

import {
  BOARD,
  E3_REGS,
  SPECIAL_CMD,
  buildSerialWithPrefix,
  describeSerialPrefix,
  decodeRideMode,
} from './protocol.js';
import { asciiToBytes, bytesToAscii, bytesToHex, u16le } from './crypto.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const hex2 = (n) => (n & 0xff).toString(16).toUpperCase().padStart(2, '0');

function cleanSerial(raw) {
  return bytesToAscii(raw, 0, raw.length)
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
}

/** Liest die 14-stellige Seriennummer vom ESC (0x20 / 0x10). */
export async function readSn(session, board = BOARD.CTRL, { timeoutMs = 1800, retries = 1 } = {}) {
  const raw = await session.readReg(board, E3_REGS.sn.index, E3_REGS.sn.len, { timeoutMs, retries });
  return cleanSerial(raw);
}

/** Liest ein U16-LE-Register und gibt null zurück, wenn es nicht antwortet. */
export async function readU16Safe(session, board, index, opts = {}) {
  try {
    const raw = await session.readReg(board, index, 2, { timeoutMs: 1600, retries: 1, ...opts });
    if (!raw || raw.length < 2) return null;
    return u16le(raw);
  } catch {
    return null;
  }
}

function fmtVersion(v) {
  if (v == null) return null;
  return `${(v >> 8) & 0xff}.${(v >> 4) & 0xf}.${v & 0xf}`;
}

/**
 * Liest die wichtigsten Telemetrie- und Statusregister.
 * Jedes Register einzeln abgesichert – nicht antwortende Register werden null.
 */
export async function readTelemetry(session) {
  const t = {};
  const ctrl = BOARD.CTRL;

  t.battery = await readU16Safe(session, ctrl, E3_REGS.battery.index);
  t.mode = await readU16Safe(session, ctrl, E3_REGS.gearMode.index);
  t.modeInfo = t.mode != null ? decodeRideMode(t.mode) : null;
  t.sGear = await readU16Safe(session, ctrl, E3_REGS.sGear.index);
  t.gearSR = await readU16Safe(session, ctrl, E3_REGS.gearSR.index);
  t.gearSRMax = await readU16Safe(session, ctrl, E3_REGS.gearSRMax.index);
  t.gearED = await readU16Safe(session, ctrl, E3_REGS.gearED.index);
  t.gearEDMax = await readU16Safe(session, ctrl, E3_REGS.gearEDMax.index);
  t.dGear = await readU16Safe(session, ctrl, E3_REGS.dGear.index);
  t.eGear = await readU16Safe(session, ctrl, E3_REGS.eGear.index);

  const speedRaw = await readU16Safe(session, ctrl, E3_REGS.speed.index);
  t.speedKmh = speedRaw != null ? Math.round(speedRaw * 0.1 * 10) / 10 : null;

  const rangeRaw = await readU16Safe(session, ctrl, E3_REGS.leftMileage.index);
  t.rangeKm = rangeRaw != null ? Math.round(rangeRaw * 0.1 * 10) / 10 : null;

  try {
    const raw = await session.readReg(ctrl, E3_REGS.mileage.index, 4, { timeoutMs: 1600, retries: 1 });
    if (raw && raw.length >= 4) {
      const km = (raw[0] | (raw[1] << 8) | (raw[2] << 16) | ((raw[3] << 24) >>> 0)) >>> 0;
      t.mileageKm = Math.round(km * 0.01 * 10) / 10;
    } else t.mileageKm = null;
  } catch {
    t.mileageKm = null;
  }

  const tempRaw = await readU16Safe(session, ctrl, E3_REGS.bodyTemp.index);
  if (tempRaw != null) {
    const signed = tempRaw & 0x8000 ? tempRaw - 0x10000 : tempRaw;
    t.tempC = Math.round(signed * 0.1 * 10) / 10;
  } else t.tempC = null;

  t.errorCode = await readU16Safe(session, ctrl, E3_REGS.errorCode.index);
  t.warnCode = await readU16Safe(session, ctrl, E3_REGS.warnCode.index);
  t.fwCtrl = fmtVersion(await readU16Safe(session, ctrl, E3_REGS.fwCtrl.index));
  t.fwBms = fmtVersion(await readU16Safe(session, ctrl, E3_REGS.fwBms.index));
  t.fwBle = fmtVersion(await readU16Safe(session, ctrl, E3_REGS.fwBle.index));

  // Erweiterte Einstellungen / Diagnose (jeweils einzeln abgesichert)
  t.startSpeedRaw = await readU16Safe(session, ctrl, 0x7f);
  t.tcs = await readU16Safe(session, ctrl, 0xf3);
  t.cruise = await readU16Safe(session, ctrl, 0x7c);
  t.singleMileageKm = await readU16Safe(session, ctrl, 0xb9);
  t.runningTimeSec = await readU16Safe(session, ctrl, 0x3b);
  t.lockFlag = await readU16Safe(session, ctrl, 0x70);

  // BMS (E3-Board 0x07, Fallback klassisch 0x22). 0-Werte gelten als „nicht verfügbar“.
  t.bmsSoc = null;
  t.bmsVoltageV = null;
  t.bmsCurrentA = null;
  for (const b of [BOARD.BMS, BOARD.BMS_CLASSIC]) {
    try {
      const rawSoc = await session.readReg(b, E3_REGS.bmsSoc.index, 2, { timeoutMs: 1400, retries: 0 });
      if (rawSoc && rawSoc.length >= 2) {
        const v = u16le(rawSoc);
        if (v > 0 && v <= 100) {
          t.bmsSoc = v;
          try {
            const rawV = await session.readReg(b, E3_REGS.bmsVoltage.index, 4, { timeoutMs: 1400, retries: 0 });
            if (rawV && rawV.length >= 4) {
              const mv = rawV[0] | (rawV[1] << 8) | (rawV[2] << 16) | ((rawV[3] << 24) >>> 0);
              if (mv > 0) t.bmsVoltageV = Math.round(mv * 0.01 * 100) / 100;
            }
            const rawA = await session.readReg(b, E3_REGS.bmsCurrent.index, 2, { timeoutMs: 1400, retries: 0 });
            if (rawA && rawA.length >= 2) {
              const a = u16le(rawA);
              const signed = a & 0x8000 ? a - 0x10000 : a;
              t.bmsCurrentA = Math.round(signed * 0.01 * 100) / 100;
            }
          } catch {
            // optionale BMS-Details
          }
          break;
        }
      }
    } catch {
      // BMS nicht erreichbar – nächsten Fallback probieren
    }
  }

  return t;
}

// ---------------------------------------------------------------------------
// Einstellungen schreiben (nur mit echtem Readback)
// ---------------------------------------------------------------------------

/** Grobe Plausibilitätsgrenzen für Startgeschwindigkeit (0,0–5,0 km/h). */
export const START_SPEED_MAX_KMH = 5;

/** Rechnet den Rohwert von 0x7F in km/h um (Zehntel oder ganze km/h, je nach Gerät). */
export function startSpeedRawToKmh(raw) {
  if (raw == null || raw < 0) return null;
  return raw > 10 ? Math.round((raw / 10) * 10) / 10 : raw;
}

/** Entscheidet anhand des gelesenen Rohwerts, ob 0x7F in Zehntel- oder ganzen km/h zählt. */
export function startSpeedScale(raw) {
  return raw != null && raw > 0 && raw <= 10 ? 1 : 10;
}

/**
 * Schreibt die Motor-Startgeschwindigkeit (0x7F) und prüft sie per Readback.
 * 0,0 km/h entspricht „Zero Start“. Lehnt die Firmware den Wert ab (z. B. weil
 * intern ein Minimum von 3,2 km/h gilt), wird das ehrlich als Fehler gemeldet.
 */
export async function runStartSpeedWrite(session, targetKmh, { onStep = null } = {}) {
  const steps = [];
  const push = (step) => {
    steps.push(step);
    if (onStep) onStep(step, steps);
    return step;
  };
  const cleanTarget = Math.max(0, Math.min(START_SPEED_MAX_KMH, Math.round(Number(targetKmh) * 10) / 10));
  if (!Number.isFinite(cleanTarget)) throw new Error('Ungültige Startgeschwindigkeit.');

  let beforeRaw = null;
  try {
    beforeRaw = await readU16Safe(session, BOARD.CTRL, 0x7f);
  } catch {
    beforeRaw = null;
  }
  const scale = startSpeedScale(beforeRaw);
  const targetRaw = Math.round(cleanTarget * scale);
  const beforeKmh = startSpeedRawToKmh(beforeRaw);
  push({
    label: 'Startgeschwindigkeit lesen (0x7F)',
    status: beforeRaw == null ? 'warn' : 'ok',
    detail: beforeRaw == null ? 'Register lieferte keine Antwort.' : `Vorher: Rohwert ${beforeRaw} (${beforeKmh ?? '?'} km/h)`,
  });

  const payload = new Uint8Array([targetRaw & 0xff, (targetRaw >> 8) & 0xff]);
  try {
    await session.writeReg(BOARD.CTRL, 0x7f, payload, { mode: 'nr', settleMs: 240 });
    push({
      label: 'Startgeschwindigkeit schreiben (0x7F, writeNR)',
      status: 'ok',
      detail: `Gesendet: ${cleanTarget.toFixed(1)} km/h (Rohwert ${targetRaw})`,
    });
  } catch (e) {
    push({ label: 'Startgeschwindigkeit schreiben (0x7F, writeNR)', status: 'fail', detail: `Senden fehlgeschlagen: ${e.message}` });
    return { success: false, targetKmh: cleanTarget, targetRaw, beforeRaw, afterRaw: null, afterKmh: beforeKmh, steps };
  }

  await sleep(260);
  let afterRaw = null;
  try {
    afterRaw = await readU16Safe(session, BOARD.CTRL, 0x7f);
  } catch {
    afterRaw = null;
  }
  const afterKmh = startSpeedRawToKmh(afterRaw);
  push({
    label: 'Readback (0x7F)',
    status: afterRaw == null ? 'fail' : afterRaw === targetRaw ? 'ok' : 'fail',
    detail: afterRaw == null ? 'Keine Antwort auf Readback.' : `Zurückgelesen: Rohwert ${afterRaw} (${afterKmh ?? '?'} km/h)`,
  });

  const success = afterRaw != null && afterRaw === targetRaw;
  return { success, targetKmh: cleanTarget, targetRaw, beforeRaw, afterRaw, beforeKmh, afterKmh, steps };
}

/** Schreibt ein U16-Register (writeNR) und liest es anschließend zurück. */
export async function writeU16Reg(session, index, value, { board = BOARD.CTRL, label = '', timeoutMs = 1800 } = {}) {
  const v = value & 0xffff;
  const payload = new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
  await session.writeReg(board, index, payload, { mode: 'nr', settleMs: 220 });
  await sleep(180);
  const raw = await session.readReg(board, index, 2, { timeoutMs, retries: 1 });
  const got = raw && raw.length >= 2 ? u16le(raw) : null;
  return { success: got === v, sent: v, readback: got, label, index };
}

/** Schreibt ein U8-Register (writeNR) und liest es anschließend als U16 zurück. */
export async function writeU8Reg(session, index, value, { board = BOARD.CTRL, label = '', timeoutMs = 1800 } = {}) {
  const v = value & 0xff;
  await session.writeReg(board, index, new Uint8Array([v]), { mode: 'nr', settleMs: 220 });
  await sleep(180);
  const raw = await session.readReg(board, index, 2, { timeoutMs, retries: 1 });
  const got = raw && raw.length >= 1 ? (raw.length >= 2 ? u16le(raw) : raw[0]) : null;
  return { success: got === v, sent: v, readback: got, label, index };
}

/** Leichtes Polling nur für die Live-Kacheln (schneller als readTelemetry). */
export async function pollLive(session) {
  const ctrl = BOARD.CTRL;
  const out = {};
  out.battery = await readU16Safe(session, ctrl, E3_REGS.battery.index, { timeoutMs: 1200, retries: 0 });
  out.mode = await readU16Safe(session, ctrl, E3_REGS.gearMode.index, { timeoutMs: 1200, retries: 0 });
  out.modeInfo = out.mode != null ? decodeRideMode(out.mode) : null;
  out.sGear = await readU16Safe(session, ctrl, E3_REGS.sGear.index, { timeoutMs: 1200, retries: 0 });
  out.gearSR = await readU16Safe(session, ctrl, E3_REGS.gearSR.index, { timeoutMs: 1200, retries: 0 });
  out.gearSRMax = await readU16Safe(session, ctrl, E3_REGS.gearSRMax.index, { timeoutMs: 1200, retries: 0 });
  const speedRaw = await readU16Safe(session, ctrl, E3_REGS.speed.index, { timeoutMs: 1200, retries: 0 });
  out.speedKmh = speedRaw != null ? Math.round(speedRaw * 0.1 * 10) / 10 : null;
  out.errorCode = await readU16Safe(session, ctrl, E3_REGS.errorCode.index, { timeoutMs: 1200, retries: 0 });
  return out;
}

// ---------------------------------------------------------------------------
// Einheiten-Erkennung für Geschwindigkeitsregister
// ---------------------------------------------------------------------------

/**
 * Ermittelt anhand vorhandener Registerwerte, ob ganze km/h (Faktor 1) oder
 * Zehntel-km/h (Faktor 10) verwendet werden.
 * Beispiele: 20 / 25 → Faktor 1; 200 / 250 → Faktor 10.
 */
export function detectSpeedFactor(values) {
  // Nur plausible Geschwindigkeitswerte (0,1–600 km/h) berücksichtigen. Register wie
  // 0x6F/0x6D können auf dem E3 andere Rohwerte (z. B. 5632) liefern und dürfen die
  // Einheitenerkennung nicht auf ×10 kippen.
  const pos = values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 600);
  if (pos.length === 0) return 1;
  // Ganze km/h: 15–60; Zehntel-km/h: 150–600. Dazwischen gilt Zehntel als wahrscheinlich.
  if (pos.some((v) => v > 60)) return 10;
  return 1;
}

export function kmhToRaw(kmh, factor) {
  return Math.round(kmh * factor);
}

export function rawToKmh(raw, factor) {
  if (raw == null) return null;
  return Math.round((raw / factor) * 100) / 100;
}

function statusIconRough(s) {
  return s;
}

// ---------------------------------------------------------------------------
// Unlock
// ---------------------------------------------------------------------------

/**
 * Entsperrt den Roller (Unlock 0x71 = 1). E3-Firmware quittiert Unlock nicht per ACK;
 * häufig startet der Roller danach neu und trennt BLE. In diesem Fall wird automatisch
 * eine Wiederverbindung inkl. Re-Authentifizierung versucht.
 */
export async function runUnlock(session, { onStep = null, onEvent = null, reconnectAttempts = 10, reconnectDelayMs = 800 } = {}) {
  const steps = [];
  const push = (step) => {
    steps.push(step);
    if (onStep) onStep(step, steps);
    return step;
  };

  try {
    await session.writeReg(BOARD.CTRL, E3_REGS.unlock.index, new Uint8Array([1]), { mode: 'nr', settleMs: 120 });
    push({
      label: 'Unlock-Befehl senden',
      status: 'ok',
      detail: `Register 0x71 auf Board 0x20 ← 01 (writeNR, ohne ACK).`,
    });
  } catch (e) {
    push({ label: 'Unlock-Befehl senden', status: 'fail', detail: `Senden fehlgeschlagen: ${e.message}` });
    return { success: false, sent: false, rebooted: false, reconnected: false, steps };
  }

  // Kurz warten – viele Roller starten nach Unlock sofort neu.
  await sleep(1300);
  if (onEvent) onEvent({ type: 'unlockWait' });

  let alive = false;
  let bleLock = null;
  const linkConnected = typeof session.link.isConnected === 'function' ? session.link.isConnected() : true;
  if (linkConnected) {
    try {
      const raw = await session.readReg(BOARD.CTRL, E3_REGS.battery.index, 2, { timeoutMs: 1200, retries: 0 });
      alive = Boolean(raw && raw.length >= 2);
    } catch {
      alive = false;
    }
  }

  if (alive) {
    push({
      label: 'Verbindung prüfen',
      status: 'ok',
      detail: 'Roller antwortet weiterhin auf verschlüsselte Leseanfragen – kein Neustart nötig.',
    });
    // Zusatzinfo: BLE-Lock-Register (Bedeutung firmwareabhängig, nur Info)
    bleLock = await readU16Safe(session, BOARD.BLE, E3_REGS.bleLock.index, { timeoutMs: 1400, retries: 0 });
    if (bleLock != null) {
      push({
        label: 'BLE-Lock-Status (Info)',
        status: 'info',
        detail: `Register 0x1C auf Board 0x21 = ${bleLock} (0x${bleLock.toString(16).toUpperCase().padStart(4, '0')}).`,
      });
    }
    push({
      label: 'Ergebnis',
      status: 'ok',
      detail: 'Unlock-Befehl gesendet und Verbindung stabil. Hinweis: E3 bestätigt Unlock nicht per Readback; ob das Schloss entriegelt ist, siehst du am Fahrzeug (Display/Anfahren).',
    });
    return { success: true, sent: true, rebooted: false, reconnected: false, bleLock, steps };
  }

  push({
    label: 'Verbindung nach Unlock',
    status: 'warn',
    detail: 'Roller hat die Bluetooth-Verbindung getrennt oder antwortet nicht mehr – typisch für einen Neustart nach dem Entsperren. Warte auf Wiederverbindung …',
  });

  try {
    await session.reconnect({
      attempts: reconnectAttempts,
      delayMs: reconnectDelayMs,
      onProgress: (p) => {
        if (onEvent) onEvent({ type: 'reconnectProgress', ...p });
      },
    });
    push({
      label: 'Wiederverbinden',
      status: 'ok',
      detail: 'Roller ist neu gestartet und wurde automatisch wiederverbunden (inkl. Authentifizierung).',
    });
    push({
      label: 'Ergebnis',
      status: 'ok',
      detail: 'Unlock-Befehl gesendet, Roller-Neustart erkannt und Verbindung wiederhergestellt. Bitte am Fahrzeug prüfen, ob es entsperrt ist.',
    });
    return { success: true, sent: true, rebooted: true, reconnected: true, steps };
  } catch (e) {
    push({
      label: 'Wiederverbinden',
      status: 'fail',
      detail: `Automatische Wiederverbindung fehlgeschlagen (${e.message}). Der Unlock-Befehl wurde gesendet, aber nicht bestätigt. Bitte in Bluefy erneut auf „Verbinden“ tippen.`,
    });
    return { success: false, sent: true, rebooted: true, reconnected: false, steps };
  }
}

// ---------------------------------------------------------------------------
// Sport 32 km/h
// ---------------------------------------------------------------------------

/**
 * Stellt 32 km/h im Sport-Modus ein.
 * Wichtig: 0x75 (Fahrmodus) ist auf dem E3 nur lesbar – der Sport-Modus wird am
 * Roller per Doppeldruck auf den Power-Knopf gewählt und hier verifiziert.
 *
 * @returns {Promise<object>} { success, stage?, modeOk, modeBefore, modeAfter, factor, targetRaw,
 *   regs: {sGear, gearSR, maxSpeed94}, readback: {sGear, gearSR, maxSpeed94, mode}, steps }
 */
export async function runSport32(session, { targetKmh = 32, allowNonSport = false, onStep = null } = {}) {
  const steps = [];
  const push = (step) => {
    steps.push(step);
    if (onStep) onStep(step, steps);
    return step;
  };
  const ctrl = BOARD.CTRL;

  // 1) Ausgangslage lesen (Seriennummer/Region + Register)
  let serial = '';
  try {
    serial = await readSn(session, ctrl, { timeoutMs: 1500, retries: 1 });
  } catch {
    serial = '';
  }
  const region = serial ? describeSerialPrefix(serial) : null;
  const modeBefore = await readU16Safe(session, ctrl, E3_REGS.gearMode.index, { timeoutMs: 1800, retries: 1 });
  const sBefore = await readU16Safe(session, ctrl, E3_REGS.sGear.index, { timeoutMs: 1800, retries: 1 });
  const srBefore = await readU16Safe(session, ctrl, E3_REGS.gearSR.index, { timeoutMs: 1800, retries: 1 });
  const srMaxBefore = await readU16Safe(session, ctrl, E3_REGS.gearSRMax.index, { timeoutMs: 1800, retries: 1 });
  const max94Before = await readU16Safe(session, ctrl, E3_REGS.maxSpeed94.index, { timeoutMs: 1800, retries: 1 });

  if (modeBefore == null && sBefore == null && srBefore == null) {
    push({
      label: 'Register lesen',
      status: 'fail',
      detail: 'Der Motorcontroller (Board 0x20) antwortet nicht auf die Geschwindigkeitsregister. Ist der Roller eingeschaltet und verbunden?',
    });
    return {
      success: false,
      stage: 'read',
      modeOk: false,
      modeBefore,
      modeAfter: null,
      factor: null,
      targetRaw: null,
      regs: {},
      readback: {},
      steps,
    };
  }

  // 2) Sport-Modus prüfen (0x75)
  let modeOk = false;
  if (modeBefore === 2) {
    modeOk = true;
    push({
      label: 'Fahrmodus prüfen (0x75)',
      status: 'ok',
      detail: 'Sport-Modus ist aktiv (0x75 = 2).',
    });
  } else if (allowNonSport) {
    modeOk = false;
    push({
      label: 'Fahrmodus prüfen (0x75)',
      status: 'warn',
      detail: `Sport-Modus ist NICHT aktiv (0x75 = ${modeBefore == null ? '?' : modeBefore}${modeBefore != null ? ' · ' + decodeRideMode(modeBefore).label : ''}). Schreibvorgang wird trotzdem versucht – Erfolg wird ohne Sport-Modus nicht bestätigt.`,
    });
  } else {
    push({
      label: 'Fahrmodus prüfen (0x75)',
      status: 'warn',
      detail:
        modeBefore == null
          ? 'Fahrmodus (0x75) konnte nicht gelesen werden.'
          : `Sport-Modus ist nicht aktiv: 0x75 = ${modeBefore} (${decodeRideMode(modeBefore).label}). Drücke am Roller den Power-Knopf DOPPELT, bis „S“ im Display erscheint.`,
    });
    return {
      success: false,
      stage: 'mode',
      modeOk: false,
      modeBefore,
      modeAfter: modeBefore,
      factor: null,
      targetRaw: null,
      regs: {},
      readback: {},
      steps,
    };
  }

  // 2b) US-Region: 32 km/h kommen aus der Region/Firmware, nicht aus BLE-Schreibzugriffen.
  if (region && region.code === 'US') {
    push({
      label: 'Region prüfen (Seriennummer)',
      status: 'ok',
      detail: `Seriennummer ${serial} → ${region.name}. Die Geschwindigkeitsregister auf dem E3 sind schreibgeschützt; 32 km/h werden über die US-Region/Firmware freigegeben.`,
    });
    push({
      label: 'Geschwindigkeitsregister (nur gelesen)',
      status: 'info',
      detail: `0x64 = ${sBefore ?? '–'}, 0x6F = ${srBefore ?? '–'}, 0x6D (Max) = ${srMaxBefore ?? '–'}, 0x94 = ${max94Before ?? '–'} – unverändert, es wird nichts geschrieben.`,
    });
    const rbMode = await readU16Safe(session, ctrl, E3_REGS.gearMode.index, { timeoutMs: 2000, retries: 2 });
    const rbSGear = await readU16Safe(session, ctrl, E3_REGS.sGear.index, { timeoutMs: 2000, retries: 2 });
    const rbGearSR = await readU16Safe(session, ctrl, E3_REGS.gearSR.index, { timeoutMs: 2000, retries: 2 });
    const rbGearSRMax = await readU16Safe(session, ctrl, E3_REGS.gearSRMax.index, { timeoutMs: 2000, retries: 2 });
    const rbMax94 = await readU16Safe(session, ctrl, E3_REGS.maxSpeed94.index, { timeoutMs: 2000, retries: 2 });
    const modeAfterOk = rbMode === 2;
    push({
      label: 'Abschließende Verifikation (frischer Readback)',
      status: modeAfterOk ? 'ok' : 'fail',
      detail:
        `0x75 = ${rbMode ?? '–'} ${modeAfterOk ? '(Sport ✓)' : '(nicht Sport ✗)'} · ` +
        `Region = ${region.name} ✓ · 0x64 = ${rbSGear ?? '–'}, 0x6F = ${rbGearSR ?? '–'}, 0x6D = ${rbGearSRMax ?? '–'}, 0x94 = ${rbMax94 ?? '–'} (nur gelesen).`,
    });
    if (modeAfterOk) {
      push({
        label: 'Ergebnis',
        status: 'ok',
        detail: `US-Region (${serial}) ist aktiv und der Sport-Modus ist eingeschaltet (0x75 = 2). Damit stehen im Sport-Modus 32 km/h zur Verfügung. Die BLE-Geschwindigkeitsregister auf dem E3 sind schreibgeschützt – eine echte Fahrt zeigt die Endgeschwindigkeit.`,
      });
    } else {
      push({
        label: 'Ergebnis',
        status: 'fail',
        detail: 'Die US-Region ist gesetzt, aber der Sport-Modus ist nicht (mehr) aktiv. Am Roller zweimal den Power-Knopf drücken, bis „S“ im Display erscheint, und erneut prüfen.',
      });
    }
    return {
      success: modeAfterOk,
      stage: modeAfterOk ? 'done' : 'verify',
      viaRegion: true,
      regionCode: region.code,
      serial,
      modeOk: modeAfterOk,
      modeBefore,
      modeAfter: rbMode,
      factor: 10,
      targetRaw: kmhToRaw(targetKmh, 10),
      regs: {},
      readback: { sGear: rbSGear, gearSR: rbGearSR, gearSRMax: rbGearSRMax, maxSpeed94: rbMax94, mode: rbMode },
      steps,
    };
  }

  // 3) Einheit automatisch erkennen (nur plausible Registerwerte)
  const factor = detectSpeedFactor([sBefore, srBefore, srMaxBefore, max94Before]);
  const targetRaw = kmhToRaw(targetKmh, factor);
  const readDetail = `Gelesen: 0x64 = ${sBefore ?? '–'}, 0x6F = ${srBefore ?? '–'}, 0x6D (Max) = ${srMaxBefore ?? '–'}, 0x94 = ${max94Before ?? '–'}`;
  push({
    label: 'Region prüfen (Seriennummer)',
    status: region && region.code === 'DE' ? 'warn' : 'info',
    detail: region
      ? `Seriennummer ${serial} → ${region.name}. ${region.code === 'DE' || region.code === 'EU' ? 'EU/DE-Firmware sperrt 32 km/h; ein BLE-Schreibversuch wird trotzdem versucht und ehrlich per Readback geprüft. Für echte 32 km/h muss die US-Region (E3: 1TEK, E3 Pro: 1TEF) per ST-Link gesetzt werden.' : 'Region unbekannt – BLE-Schreibversuch mit Readback.'}`
      : 'Seriennummer/Region konnte nicht gelesen werden – BLE-Schreibversuch mit Readback.',
  });
  push({
    label: 'Einheit der Geschwindigkeitsregister erkennen',
    status: 'info',
    detail: `${readDetail} → Skalierung ${factor === 10 ? 'Zehntel-km/h (×0,1)' : 'ganze km/h (×1)'} → Zielwert ${targetRaw} für ${targetKmh} km/h.`,
  });

  // 4) Schreiben mit Readback
  const regs = {};
  const targets = [
    { key: 'sGear', index: E3_REGS.sGear.index, name: 'S-Gang-Limit (0x64)' },
    { key: 'gearSR', index: E3_REGS.gearSR.index, name: 'GearSR (0x6F)' },
    { key: 'maxSpeed94', index: E3_REGS.maxSpeed94.index, name: 'MaxSpeed (0x94)' },
  ];

  for (const t of targets) {
    let res;
    try {
      res = await session.writeU16Verify(ctrl, t.index, targetRaw, { preferMode: 'nr' });
    } catch (e) {
      res = { ok: false, before: null, after: null, usedMode: 'nr', error: e.message };
    }
    regs[t.key] = res;
    const beforeTxt = res.before == null ? '–' : `${res.before} (${rawToKmh(res.before, factor)} km/h)`;
    const afterTxt = res.after == null ? '–' : `${res.after} (${rawToKmh(res.after, factor)} km/h)`;
    if (res.ok) {
      push({
        label: `${t.name} schreiben`,
        status: 'ok',
        detail: `Vorher ${beforeTxt} → gesetzt ${targetRaw}, Readback ${afterTxt} · Modus: ${res.usedMode === 'ack' ? 'Write mit ACK (0x02)' : 'writeNR (0x03)'}.`,
      });
    } else if (res.after == null && res.before == null) {
      push({
        label: `${t.name} schreiben`,
        status: 'warn',
        detail: `Register ist nicht lesbar (kein Readback möglich) – Wert ${targetRaw} wurde gesendet, kann aber nicht verifiziert werden.${res.error ? ' (' + res.error + ')' : ''}`,
      });
    } else {
      push({
        label: `${t.name} schreiben`,
        status: 'fail',
        detail: `Vorher ${beforeTxt} → gesendet ${targetRaw}, Readback ${afterTxt} ≠ ${targetRaw}. Der Roller hat den Wert nicht übernommen.`,
      });
    }
  }

  // 5) Abschließende Frisch-Verifikation
  const rbSGear = await readU16Safe(session, ctrl, E3_REGS.sGear.index, { timeoutMs: 2000, retries: 2 });
  const rbGearSR = await readU16Safe(session, ctrl, E3_REGS.gearSR.index, { timeoutMs: 2000, retries: 2 });
  const rbMax94 = await readU16Safe(session, ctrl, E3_REGS.maxSpeed94.index, { timeoutMs: 2000, retries: 2 });
  const rbMode = await readU16Safe(session, ctrl, E3_REGS.gearMode.index, { timeoutMs: 2000, retries: 2 });

  const readback = { sGear: rbSGear, gearSR: rbGearSR, maxSpeed94: rbMax94, mode: rbMode };
  const modeAfterOk = rbMode === 2;
  const requiredOk = rbSGear === targetRaw && rbGearSR === targetRaw;
  const max94Ok = rbMax94 === targetRaw;
  const max94Unreadable = rbMax94 == null;
  const success = requiredOk && modeAfterOk && (max94Ok || max94Unreadable);

  push({
    label: 'Abschließende Verifikation (frischer Readback)',
    status: success ? 'ok' : 'fail',
    detail:
      `0x64 = ${rbSGear ?? '–'} ${rbSGear === targetRaw ? '✓' : '✗'} · ` +
      `0x6F = ${rbGearSR ?? '–'} ${rbGearSR === targetRaw ? '✓' : '✗'} · ` +
      `0x94 = ${rbMax94 == null ? 'nicht lesbar' : rbMax94} ${max94Ok ? '✓' : max94Unreadable ? '(nicht verifizierbar)' : '✗'} · ` +
      `0x75 = ${rbMode == null ? '–' : rbMode} ${modeAfterOk ? '(Sport ✓)' : '(nicht Sport ✗)'}.`,
  });

  if (success) {
    push({
      label: 'Ergebnis',
      status: 'ok',
      detail: `32-km/h-Register im Sport-Modus gesetzt und per Readback bestätigt (0x64 & 0x6F = ${targetRaw}${max94Ok ? ', 0x94 = ' + targetRaw : ', 0x94 nicht verifizierbar'}). Hinweis: Ob die reale Endgeschwindigkeit tatsächlich 32 km/h erreicht, hängt zusätzlich von Firmware/Region (VCU) ab und lässt sich nur bei einer Fahrt prüfen.`,
    });
  } else {
    const reasons = [];
    if (!modeAfterOk) reasons.push('Sport-Modus nicht (mehr) aktiv');
    if (rbSGear !== targetRaw) reasons.push(`0x64 Readback ${rbSGear ?? '–'} statt ${targetRaw}`);
    if (rbGearSR !== targetRaw) reasons.push(`0x6F Readback ${rbGearSR ?? '–'} statt ${targetRaw}`);
    if (!max94Ok && !max94Unreadable) reasons.push(`0x94 Readback ${rbMax94 ?? '–'} statt ${targetRaw}`);
    push({
      label: 'Ergebnis',
      status: 'fail',
      detail: `Nicht vollständig bestätigt: ${reasons.join('; ')}. Ursache: Die E3-Firmware nimmt Geschwindigkeitswerte nicht per BLE an (Register sind auf dem E3 schreibgeschützt). Für echte 32 km/h die Seriennummer per ST-Link auf die US-Region umstellen (E3: 1TEK…, E3 Pro: 1TEF…), Roller neu starten und im Sport-Modus fahren – die Region wird hier bereits als ${region ? region.name : 'unbekannt'} gelesen.`,
    });
  }

  return {
    success,
    stage: success ? 'done' : 'verify',
    viaRegion: false,
    regionCode: region ? region.code : null,
    serial,
    modeOk: modeAfterOk,
    modeBefore,
    modeAfter: rbMode,
    factor,
    targetRaw,
    regs,
    readback,
    steps,
  };
}

// ---------------------------------------------------------------------------
// Seriennummer / Region
// ---------------------------------------------------------------------------

export function isValidSerial(sn) {
  return /^[A-Z0-9]{14}$/.test(String(sn || '').toUpperCase());
}

export { buildSerialWithPrefix, describeSerialPrefix, SPECIAL_CMD };

/**
 * Versucht die Seriennummer (14 ASCII) zu schreiben und verifiziert per Readback (0x10 / 0x20).
 * Probiert mehrere in der Referenz dokumentierte Schreibwege, berichtet jeden exakt.
 */
export async function runSnWrite(session, newSnRaw, { onStep = null, settleMs = 400 } = {}) {
  const newSn = String(newSnRaw || '').toUpperCase().trim();
  const steps = [];
  const push = (step) => {
    steps.push(step);
    if (onStep) onStep(step, steps);
    return step;
  };

  if (!isValidSerial(newSn)) {
    push({
      label: 'Seriennummer prüfen',
      status: 'fail',
      detail: `Ungültige Seriennummer „${newSn}“ – erwartet werden genau 14 Zeichen (A–Z, 0–9).`,
    });
    return { success: false, original: '', target: newSn, finalSn: '', steps };
  }

  let original = '';
  try {
    original = await readSn(session);
    push({
      label: 'Original-Seriennummer lesen (0x10)',
      status: 'ok',
      detail: original ? `Aktuell gespeichert: ${original}` : 'Register 0x10 lieferte einen leeren Wert.',
    });
  } catch (e) {
    push({ label: 'Original-Seriennummer lesen (0x10)', status: 'warn', detail: `Konnte nicht gelesen werden: ${e.message}` });
  }

  const payload = asciiToBytes(newSn, 14);
  const attempts = [
    {
      label: 'Versuch 1: ESC WriteNR (cmd 0x03) → 0x20 / 0x10',
      run: () => session.writeReg(BOARD.CTRL, E3_REGS.sn.index, payload, { mode: 'nr', settleMs }),
    },
    {
      label: 'Versuch 2: ESC Write mit ACK (cmd 0x02) → 0x20 / 0x10',
      run: () => session.writeReg(BOARD.CTRL, E3_REGS.sn.index, payload, { mode: 'ack', settleMs }),
    },
    {
      label: 'Versuch 3: VCU wSN (s_cmd 0x18) → 0x16 / 0x10',
      run: () => session.sendSpecial(BOARD.VCU, SPECIAL_CMD.WSN, E3_REGS.sn.index, payload, { settleMs }),
    },
    {
      label: 'Versuch 4: ESC wSN (s_cmd 0x18) → 0x20 / 0x10',
      run: () => session.sendSpecial(BOARD.CTRL, SPECIAL_CMD.WSN, E3_REGS.sn.index, payload, { settleMs }),
    },
  ];

  let finalSn = '';
  for (const att of attempts) {
    let sendError = null;
    try {
      await att.run();
    } catch (e) {
      sendError = e.message;
    }
    await sleep(250);
    let rb = '';
    try {
      rb = await readSn(session, BOARD.CTRL, { timeoutMs: 2000, retries: 2 });
    } catch (e) {
      rb = '';
    }
    finalSn = rb;
    const ok = rb === newSn;
    if (ok) {
      push({
        label: att.label,
        status: 'ok',
        detail: `Readback 0x10 = ${rb} – Seriennummer wurde übernommen.${original && original !== rb ? ` (vorher: ${original})` : ''}`,
      });
      break;
    }
    push({
      label: att.label,
      status: 'fail',
      detail: sendError
        ? `Senden fehlgeschlagen: ${sendError}`
        : `Readback 0x10 = ${rb || '–'} (unverändert${rb && rb !== newSn ? ' ≠ Ziel' : ''}). Firmware hat den Schreibversuch ignoriert oder abgelehnt.`,
    });
  }

  const success = finalSn === newSn;
  if (success) {
    push({
      label: 'Ergebnis',
      status: 'ok',
      detail: `Seriennummer geändert: ${original || '?'} → ${newSn}. Die neue Region wird oft erst nach einem Neustart des Rollers aktiv. Führe danach „Sport 32 km/h“ erneut aus und prüfe die reale Endgeschwindigkeit.`,
    });
  } else {
    push({
      label: 'Ergebnis',
      status: 'fail',
      detail: `Seriennummer wurde NICHT geändert (Readback: ${finalSn || '–'}). Kein Erfolg – die Firmware dieses Rollers hat alle Schreibwege abgelehnt. Es wurde nichts dauerhaft verändert.`,
    });
  }

  return { success, original, target: newSn, finalSn: finalSn || original, steps };
}
