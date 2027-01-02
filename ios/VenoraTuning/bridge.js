/* VenoraTuning – Web-Bluetooth-Brücke für die native iOS-App (WKWebView + CoreBluetooth).
 *
 * Wird von der App vor dem Laden der Seite injiziert und stellt window.__VENORA_BLUETOOTH__
 * mit dem Teil der Web-Bluetooth-API bereit, den js/ninebot.js verwendet:
 *   requestDevice, gatt.connect/disconnect/getPrimaryServices, Service-/Characteristic-Objekte,
 *   readValue, writeValue(WithoutResponse/WithResponse), start/stopNotifications,
 *   characteristicvaluechanged- und gattserverdisconnected-Events.
 *
 * Die eigentliche Bluetooth-Arbeit macht Objective-C (BluetoothBridge.m); hier werden nur
 * Aufrufe an den Message-Handler "venoraBLE" übersetzt und Ereignisse verarbeitet.
 */
(function () {
  'use strict';

  var handlers = window.webkit && window.webkit.messageHandlers ? window.webkit.messageHandlers.venoraBLE : null;
  if (!handlers) return;

  function makeError(message, name) {
    var e = new Error(message || 'Bluetooth-Fehler');
    e.name = name || 'NetworkError';
    return e;
  }

  function call(method, params) {
    return Promise.resolve()
      .then(function () {
        return handlers.postMessage({ method: method, params: params || {} });
      })
      .then(function (reply) {
        if (!reply) throw makeError('Keine Antwort von der iOS-Bluetooth-Brücke.');
        if (reply.ok === false) {
          var err = reply.error || {};
          throw makeError(err.message || 'Bluetooth-Fehler', err.name || 'NetworkError');
        }
        return reply.result;
      });
  }

  // ---- Base64 <-> Bytes -------------------------------------------------------

  function b64ToBytes(b64) {
    var bin = atob(b64 || '');
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(u8) {
    var bin = '';
    for (var i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin);
  }

  function valueToBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Array.isArray(value)) return Uint8Array.from(value);
    throw makeError('Ungültiger Datenwert für writeValue.', 'TypeError');
  }

  // ---- Zustand ---------------------------------------------------------------

  var devicesById = {};
  var charsByKey = {}; // "id|service|char" -> Characteristic
  var activeScan = null;

  function charKey(id, service, characteristic) {
    return String(id).toLowerCase() + '|' + String(service).toLowerCase() + '|' + String(characteristic).toLowerCase();
  }

  // ---- GATT-Objekte ----------------------------------------------------------

  function makeCharacteristic(device, serviceUuid, info) {
    var id = device.id;
    var su = String(serviceUuid).toLowerCase();
    var cu = String(info.uuid).toLowerCase();
    var listeners = {};
    var ch = {
      uuid: cu,
      service: null,
      properties: info.properties || {},
      value: null,
      _notifying: false,
      addEventListener: function (type, fn) {
        if (typeof fn !== 'function') return;
        var list = (listeners[type] = listeners[type] || []);
        if (list.indexOf(fn) < 0) list.push(fn);
      },
      removeEventListener: function (type, fn) {
        var list = listeners[type];
        if (!list) return;
        var i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      _emit: function (type) {
        var list = (listeners[type] || []).slice();
        var ev = { type: type, target: ch };
        for (var i = 0; i < list.length; i++) {
          try {
            list[i](ev);
          } catch (e) {
            try {
              console.error('characteristicvaluechanged-Listener:', e);
            } catch (_) {
              /* egal */
            }
          }
        }
      },
      readValue: function () {
        return call('read', { id: id, service: su, characteristic: cu }).then(function (res) {
          var u8 = b64ToBytes((res && res.data) || '');
          var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
          ch.value = dv;
          return dv;
        });
      },
      writeValueWithoutResponse: function (value) {
        return Promise.resolve().then(function () {
          var data = bytesToB64(valueToBytes(value));
          return call('write', { id: id, service: su, characteristic: cu, data: data, withResponse: false });
        }).then(function () {
          return undefined;
        });
      },
      writeValueWithResponse: function (value) {
        return Promise.resolve().then(function () {
          var data = bytesToB64(valueToBytes(value));
          return call('write', { id: id, service: su, characteristic: cu, data: data, withResponse: true });
        }).then(function () {
          return undefined;
        });
      },
      startNotifications: function () {
        return call('notify', { id: id, service: su, characteristic: cu, enabled: true }).then(function () {
          ch._notifying = true;
          return ch;
        });
      },
      stopNotifications: function () {
        if (!ch._notifying) return Promise.resolve(ch);
        return call('notify', { id: id, service: su, characteristic: cu, enabled: false })
          .catch(function () {})
          .then(function () {
            ch._notifying = false;
            return ch;
          });
      },
    };
    ch.writeValue = ch.writeValueWithResponse;
    charsByKey[charKey(id, su, cu)] = ch;
    return ch;
  }

  function makeService(device, info) {
    var uuid = String(info.uuid).toLowerCase();
    var chars = [];
    var byUuid = {};
    var svc = {
      uuid: uuid,
      device: device,
      isPrimary: true,
      getCharacteristic: function (cu) {
        var key = String(cu).toLowerCase();
        if (!byUuid[key]) return Promise.reject(makeError('Characteristic ' + cu + ' not found', 'NotFoundError'));
        return Promise.resolve(byUuid[key]);
      },
      getCharacteristics: function () {
        return Promise.resolve(chars.slice());
      },
    };
    var list = info.characteristics || [];
    for (var i = 0; i < list.length; i++) {
      var ch = makeCharacteristic(device, uuid, list[i]);
      ch.service = svc;
      chars.push(ch);
      byUuid[ch.uuid] = ch;
    }
    return svc;
  }

  function makeDevice(info) {
    var devListeners = {};
    var dev = null;
    var server = null;
    var gatt = {
      device: null,
      connected: false,
      _services: [],
      connect: function () {
        var services = (dev._optionalServices || []).slice();
        return call('connect', { id: dev.id, services: services }).then(function (res) {
          // Alte Characteristic-Referenzen dieses Geräts aus dem Registry entfernen
          var prefix = String(dev.id).toLowerCase() + '|';
          var keys = Object.keys(charsByKey);
          for (var k = 0; k < keys.length; k++) {
            if (keys[k].indexOf(prefix) === 0) delete charsByKey[keys[k]];
          }
          var list = (res && res.services) || [];
          gatt._services = [];
          for (var i = 0; i < list.length; i++) gatt._services.push(makeService(dev, list[i]));
          gatt.connected = true;
          return server;
        });
      },
      disconnect: function () {
        if (!gatt.connected) return;
        gatt.connected = false;
        call('disconnect', { id: dev.id }).catch(function () {});
      },
      getPrimaryServices: function () {
        return Promise.resolve(gatt._services.slice());
      },
      getPrimaryService: function (uuid) {
        var u = String(uuid).toLowerCase();
        for (var i = 0; i < gatt._services.length; i++) {
          if (gatt._services[i].uuid === u) return Promise.resolve(gatt._services[i]);
        }
        return Promise.reject(makeError('Service ' + uuid + ' not found', 'NotFoundError'));
      },
    };
    dev = {
      id: info.id,
      name: info.name || '',
      gatt: gatt,
      _optionalServices: (info.services || []).slice(),
      addEventListener: function (type, fn) {
        if (typeof fn !== 'function') return;
        var list = (devListeners[type] = devListeners[type] || []);
        if (list.indexOf(fn) < 0) list.push(fn);
      },
      removeEventListener: function (type, fn) {
        var list = devListeners[type];
        if (!list) return;
        var i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      _emit: function (type) {
        var list = (devListeners[type] || []).slice();
        var ev = { type: type, target: dev };
        for (var i = 0; i < list.length; i++) {
          try {
            list[i](ev);
          } catch (e) {
            try {
              console.error('device-Listener:', e);
            } catch (_) {
              /* egal */
            }
          }
        }
      },
    };
    gatt.device = dev;
    server = {
      device: dev,
      getPrimaryServices: function () {
        return gatt.getPrimaryServices();
      },
      getPrimaryService: function (uuid) {
        return gatt.getPrimaryService(uuid);
      },
    };
    return dev;
  }

  // ---- Geräteauswahl (Overlay) ------------------------------------------------

  function el(tag, css, text) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }

  function openPicker(scan) {
    var root = el(
      'div',
      'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:18px;box-sizing:border-box;background:rgba(3,5,9,.84);-webkit-backdrop-filter:blur(9px);backdrop-filter:blur(9px);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif;color:#e9f0fc;'
    );
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    var card = el(
      'div',
      'width:100%;max-width:420px;max-height:82vh;display:flex;flex-direction:column;overflow:hidden;border-radius:22px;border:1px solid rgba(130,160,215,.28);background:linear-gradient(180deg,#141d2c 0%,#0b111b 100%);box-shadow:0 28px 80px rgba(0,0,0,.65);'
    );
    var head = el('div', 'padding:18px 18px 8px;');
    head.appendChild(el('div', 'font-size:19px;font-weight:800;letter-spacing:-.02em;', 'Roller auswählen'));
    var sub = el('div', 'margin-top:5px;font-size:13px;line-height:1.45;color:#93a6c4;', 'Suche läuft … Schalte den Roller ein und warte einen Moment.');
    head.appendChild(sub);
    card.appendChild(head);
    var list = el(
      'div',
      'flex:1;min-height:96px;max-height:52vh;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:4px 12px 8px;'
    );
    card.appendChild(list);
    var foot = el('div', 'display:flex;gap:10px;padding:10px 14px 16px;');
    var cancel = el(
      'button',
      'flex:1;padding:13px 14px;border-radius:13px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.07);color:#e9f0fc;font:inherit;font-size:15px;font-weight:600;cursor:pointer;-webkit-tap-highlight-color:transparent;',
      'Abbrechen'
    );
    cancel.type = 'button';
    cancel.addEventListener('click', function () {
      cancelScan(scan);
    });
    foot.appendChild(cancel);
    card.appendChild(foot);
    root.appendChild(card);
    (document.body || document.documentElement).appendChild(root);
    scan.root = root;
    scan.subEl = sub;
    scan.listEl = list;
    scan.sig = '';
    renderScanList(scan);
  }

  function closePicker(scan) {
    if (scan.root && scan.root.parentNode) scan.root.parentNode.removeChild(scan.root);
    scan.root = null;
    scan.listEl = null;
    scan.subEl = null;
  }

  function cancelScan(scan) {
    if (activeScan !== scan) return;
    activeScan = null;
    closePicker(scan);
    call('stopScan', {}).catch(function () {});
    scan.reject(makeError('Geräteauswahl abgebrochen.', 'NotFoundError'));
  }

  function pickDevice(scan, d) {
    if (activeScan !== scan) return;
    activeScan = null;
    closePicker(scan);
    call('stopScan', {}).catch(function () {});
    var dev = makeDevice({ id: d.id, name: d.name, services: scan.options.optionalServices || [] });
    devicesById[d.id] = dev;
    scan.resolve(dev);
  }

  function renderScanList(scan) {
    if (!scan.listEl) return;
    var devices = [];
    scan.devices.forEach(function (d) {
      devices.push(d);
    });
    // Roller-Namen zuerst, danach stärkstes Signal (RSSI) – iOS listet sonst alle BLE-Geräte.
    var scooterRe = /(kick|ninebot|segway|^E3|^NB|^S1D|^1T)/i;
    devices.sort(function (a, b) {
      var va = scooterRe.test(a.name || '') ? 0 : 1;
      var vb = scooterRe.test(b.name || '') ? 0 : 1;
      if (va !== vb) return va - vb;
      var ra = typeof a.rssi === 'number' ? a.rssi : -999;
      var rb = typeof b.rssi === 'number' ? b.rssi : -999;
      return rb - ra;
    });
    var sig = devices
      .map(function (d) {
        return d.id + ':' + d.name;
      })
      .join('|');
    if (sig === scan.sig) return;
    scan.sig = sig;
    scan.listEl.textContent = '';
    if (!devices.length) {
      scan.subEl.textContent = 'Suche läuft … Schalte den Roller ein und warte einen Moment.';
      scan.listEl.appendChild(
        el('div', 'padding:20px 8px;text-align:center;color:#8fa3c2;font-size:14px;', 'Noch keine Geräte gefunden …')
      );
      return;
    }
    scan.subEl.textContent = 'Tippe auf deinen Roller (bei E3 / E3 Pro heißt er oft „KickScooter“ oder „E3…“).';
    devices.forEach(function (d) {
      var row = el(
        'button',
        'display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;box-sizing:border-box;padding:13px 14px;margin:6px 0;border-radius:13px;border:1px solid rgba(130,160,215,.22);background:rgba(255,255,255,.055);color:#e9f0fc;font:inherit;font-size:15px;text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent;'
      );
      row.type = 'button';
      row.appendChild(el('span', 'font-weight:700;word-break:break-word;', d.name || 'Unbenannt'));
      var rssi = typeof d.rssi === 'number' && d.rssi > -127 ? d.rssi + ' dBm' : '';
      row.appendChild(el('span', 'flex:none;font-size:12px;color:#8fa3c2;white-space:nowrap;', (rssi ? rssi + ' ' : '') + '›'));
      row.addEventListener('click', function () {
        pickDevice(scan, d);
      });
      scan.listEl.appendChild(row);
    });
  }

  // ---- Eingehende Ereignisse von iOS -----------------------------------------

  function handleScanEvent(ev) {
    if (!activeScan) return;
    var list = ev.devices || [];
    var changed = false;
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      if (!d || !d.id) continue;
      var prev = activeScan.devices.get(d.id);
      if (!prev || prev.name !== d.name) {
        activeScan.devices.set(d.id, { id: d.id, name: d.name || '', rssi: d.rssi });
        changed = true;
      }
    }
    if (changed) renderScanList(activeScan);
  }

  function handleValueEvent(ev) {
    var ch = charsByKey[charKey(ev.id, ev.service, ev.characteristic)];
    if (!ch) return;
    var u8 = b64ToBytes(ev.data || '');
    ch.value = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    ch._emit('characteristicvaluechanged');
  }

  function handleDisconnectedEvent(ev) {
    var dev = devicesById[ev.id];
    if (!dev) return;
    var was = dev.gatt.connected;
    dev.gatt.connected = false;
    if (was) dev._emit('gattserverdisconnected');
  }

  window.__VENORA_BLE_EVENT__ = function (ev) {
    if (!ev || !ev.type) return;
    try {
      if (ev.type === 'scan') handleScanEvent(ev);
      else if (ev.type === 'value') handleValueEvent(ev);
      else if (ev.type === 'disconnected') handleDisconnectedEvent(ev);
    } catch (e) {
      try {
        console.error('VenoraBLE-Ereignis:', e);
      } catch (_) {
        /* egal */
      }
    }
  };

  // ---- requestDevice ---------------------------------------------------------

  function requestDevice(options) {
    return new Promise(function (resolve, reject) {
      if (activeScan) {
        reject(makeError('Es läuft bereits eine Gerätesuche.', 'InvalidStateError'));
        return;
      }
      var scan = {
        devices: new Map(),
        options: options || {},
        resolve: resolve,
        reject: reject,
        root: null,
        listEl: null,
        subEl: null,
        sig: '',
      };
      activeScan = scan;
      if (typeof document !== 'undefined' && document.createElement) openPicker(scan);
      call('startScan', { services: scan.options.optionalServices || [] }).catch(function (err) {
        if (activeScan === scan) {
          activeScan = null;
          closePicker(scan);
          reject(err);
        }
      });
    });
  }

  // ---- Persistenter Schlüssel-Wert-Speicher (iOS-Keychain) --------------------
  // Wird u. a. für das Encryption2-Pairing-Passwort genutzt. Die Keychain-Daten
  // überleben (im Gegensatz zu WKWebView-localStorage) auch eine Neuinstallation
  // bzw. ein SideStore-Update.

  function storageGet(key) {
    return call('storageGet', { key: String(key || '') }).then(function (res) {
      if (!res || res.value == null) return null;
      return String(res.value);
    });
  }

  function storageSet(key, value) {
    var remove = value == null;
    return call('storageSet', {
      key: String(key || ''),
      value: remove ? '' : String(value),
      remove: remove,
    }).then(function () {
      return true;
    });
  }

  function storageList(prefix) {
    return call('storageList', { prefix: String(prefix || '') }).then(function (res) {
      return (res && res.items) || {};
    });
  }

  window.__VENORA_BLUETOOTH__ = {
    requestDevice: requestDevice,
    getAvailability: function () {
      return Promise.resolve(true);
    },
    storageGet: storageGet,
    storageSet: storageSet,
    storageList: storageList,
  };
})();
