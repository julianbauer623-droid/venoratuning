/* VenoraTuning – Installations-Website: AltStore-Deep-Links, Kopieren, Metadaten. */
(function () {
  'use strict';

  var isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  var toastEl = document.getElementById('toast');
  var toastTimer = null;

  function toast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.hidden = false;
    toastEl.classList.add('toast-show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove('toast-show');
      toastTimer = setTimeout(function () { toastEl.hidden = true; }, 220);
    }, 4200);
  }

  // AltStore-/SideStore-Links funktionieren nur auf dem iPhone. Auf dem Desktop
  // freundlich erklären, statt in eine Fehlermeldung des Browsers zu laufen.
  var links = document.querySelectorAll('a[data-altstore]');
  Array.prototype.forEach.call(links, function (link) {
    link.addEventListener('click', function (event) {
      if (isIOS) return;
      event.preventDefault();
      var href = link.getAttribute('href') || '';
      if (href.indexOf('sidestore://') === 0) {
        toast('SideStore-Link nur auf dem iPhone gültig. Alternativ die IPA herunterladen oder die Quell-URL kopieren.');
      } else {
        toast('Bitte diese Seite auf dem iPhone in Safari öffnen – dort öffnet der Button AltStore. Auf dem PC: IPA herunterladen oder Quell-URL kopieren.');
      }
    });
  });

  // Quell-URL kopieren (Clipboard-API mit Fallback für ältere Browser / file://).
  function legacyCopy(text) {
    return new Promise(function (resolve, reject) {
      try {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        document.body.appendChild(area);
        area.focus();
        area.select();
        area.setSelectionRange(0, area.value.length);
        var ok = document.execCommand('copy');
        document.body.removeChild(area);
        if (ok) resolve(); else reject(new Error('copy failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext !== false) {
      return navigator.clipboard.writeText(text).catch(function () { return legacyCopy(text); });
    }
    return legacyCopy(text);
  }

  var copyButtons = document.querySelectorAll('[data-copy]');
  Array.prototype.forEach.call(copyButtons, function (button) {
    button.addEventListener('click', function () {
      var text = button.getAttribute('data-copy') || '';
      copyText(text).then(function () {
        var previous = button.textContent;
        button.textContent = 'Kopiert ✓';
        toast('Quell-URL kopiert. In AltStore Classic unter Browse → Sources → + einfügen.');
        setTimeout(function () { button.textContent = previous; }, 2200);
      }).catch(function () {
        toast('Kopieren nicht möglich – URL im Kasten gedrückt halten und manuell kopieren.');
      });
    });
  });

  // Metadaten aus altstore.json laden (Version, Größe, Datum), damit die Seite
  // nach jedem Release automatisch die aktuellen Werte anzeigt.
  function formatSize(bytes) {
    if (typeof bytes !== 'number' || bytes <= 0) return '–';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2).replace('.', ',') + ' MB';
  }

  function formatDate(iso) {
    if (!iso) return '–';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '–';
    try {
      return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
    } catch (err) {
      return d.toISOString().slice(0, 10);
    }
  }

  function setText(id, value) {
    var el = document.getElementById(id);
    if (el && value) el.textContent = value;
  }

  function applySource(data) {
    var app = data && data.apps && data.apps[0];
    var version = app && app.versions && app.versions[0];
    if (!app || !version) return;
    var ver = String(version.version || '');
    var build = version.buildVersion ? ' (Build ' + version.buildVersion + ')' : '';
    setText('versionPill', 'v' + ver);
    setText('inlineVersion', ver);
    setText('metaVersion', ver + build);
    setText('metaMinOS', version.minOSVersion || '15.0');
    setText('metaSize', formatSize(version.size));
    setText('metaDate', formatDate(version.date));
    setText('footVersion', 'Version ' + ver);
    var sizeBadge = document.getElementById('sizeBadge');
    if (sizeBadge) {
      sizeBadge.textContent = 'Unsigned IPA · ' + formatSize(version.size) + ' · für Sideloadly oder manuelle Installation';
    }
  }

  if (typeof fetch === 'function') {
    fetch('altstore.json', { cache: 'no-store' })
      .then(function (resp) { if (!resp.ok) throw new Error('HTTP ' + resp.status); return resp.json(); })
      .then(applySource)
      .catch(function () { /* Lokale Vorschau / offline: statische Werte bleiben stehen. */ });
  }
})();
