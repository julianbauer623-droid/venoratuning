# VenoraTuning – Segway-Ninebot E3 / E3 Pro BLE Studio

Web-App für **Bluefy auf dem iPhone** (Web Bluetooth) **und als native iOS-App (AltStore / Sideloadly)** – beide nutzen dieselbe Oberfläche und Protokollschicht. Die App verbindet sich direkt mit einem **Segway-Ninebot E3** oder **E3 Pro** und führt folgende Aktionen mit **echter Readback-Verifikation** aus:

- **Roller entsperren** (Unlock `0x71`, inkl. automatischer Wiederverbindung, falls der Roller danach neu startet)
- **Sport-Modus · 32 km/h prüfen** (prüft zuerst den Fahrmodus `0x75`; bei US-Region `1TEK`/`1TEF` wird 32 km/h ohne BLE-Schreibzugriff als Regionsfreigabe bestätigt, bei DE/EU werden `0x64`, `0x6F` und `0x94` versucht und per frischem Readback ehrlich geprüft – die E3-Firmware ignoriert sie)
- **Region / Seriennummer** (E3: EU `1TEB` / DE `1TEC` / US `1TEK`; E3 Pro: EU `1TEG` / DE `1TEH` / US `1TEF`, nur Zeichen 1–4 ändern sich; Original-SN-Backup mit Wiederherstellung; echte US-Region per ST-Link/TorqueFlasher)
- **Live-Telemetrie** (Akku, Modus, S-Limit, GearSR, Tempo, Reichweite, km-Stand, Temperatur, Fehler/Warnung, Firmware)
- **Rotes SHU-inspiriertes Redesign (v1.3.1)** mit Home-Verbindungsansicht, Info-Tab (BLE/DRV/BMS, Seriennummer, Region, km-Stand, Device details, Battery-Sheet), Live-Dashboard mit Tacho-Gauge und anpassbaren Karten, Tools-Tab mit Reglern/Schaltern (Sport max speed, Drive max speed, Motor start speed, TCS, Cruise, Lock, mph) und Utilities-Sheet (Automation, Change region, Maintenance, Commands)
- **Robuste Encryption2-Pairing-Wiederverbindung (v1.3.1)**: Das vom Roller gespeicherte Pairing-Passwort wird in der iOS-Keychain (überlebt Neuinstallation/SideStore-Update) und zusätzlich in localStorage unter Geräte-ID **und** Seriennummer gespeichert. Beim Verbinden werden alle bekannten Passwörter automatisch probiert – auch wenn sich die Bluetooth-Geräte-ID nach einem Update ändert. Nur wenn keins passt, erscheint der Power-Knopf-Dialog (mit ehrlichem Hinweis, dass viele Firmwarestände ein neues Pairing bei gespeichertem Passwort ablehnen).
- **Zero-Start-Test für den E3** (Motor start speed `0x7F`): Regler bis `0,0 km/h` sowie Button „Zero Start testen“ schreiben `0x7F` per BLE und prüfen den Wert per Readback. Ob die Stock-Firmware `0,0 km/h` akzeptiert oder eine Mindest-Startgeschwindigkeit erzwingt, meldet die App ehrlich als „bestätigt“ oder „nicht übernommen“.
- **Ehrliche Grenzen statt Attrappen:** Flash-Tab (Load ZIP/From Repo/SHFW) und Config-Tab („SHFW nicht erkannt“) sind bewusst nicht freigeschaltet; SHU-Firmware-Flash, SHFW-Konfiguration und der SHU-Server-Unlock werden nicht nachgebaut oder vorgetäuscht.
- **Diagnose** (Raw-Register lesen/schreiben, Hex-Protokoll mit Kopier-/Exportfunktion, optionaler App-Key-Modus `<SERIAL>_decrypt`)

> **Wichtig – rechtlich & technisch ehrlich:**
> - Nutzung **nur auf Privatgelände**. Auf öffentlichen Straßen in Deutschland erlischt bei Änderungen an der bauartgenehmigten Höchstgeschwindigkeit die Betriebserlaubnis (ABE); der Versicherungsschutz kann entfallen.
> - **Region/VCU-Hürde:** Die deutschen E3-Modelle (`1TEC…`, 20 km/h) sind über Firmware/VCU/Seriennummer regionsbegrenzt. Die BLE-Geschwindigkeitsregister (`0x64`, `0x6F`, `0x94`) sind auf dem E3 schreibgeschützt; echte 32 km/h kommen aus der US-Region (`1TEK…` E3 / `1TEF…` E3 Pro), die per ST-Link (z. B. TorqueFlasher) geschrieben wird. Die App bestätigt einen Schreibvorgang nur bei echtem Readback und meldet sonst ehrlich „nicht bestätigt“ mit Hinweis auf die US-Region. Ob 32 km/h real erreicht werden, zeigt sich erst bei einer Fahrt.
> - Es gibt **keine Cloud, kein Konto und keine Telemetrie**. Alle Bluetooth- und Krypto-Berechnungen laufen im Browser auf dem iPhone; der Server liefert nur statische Dateien aus.

---

## 1. Voraussetzungen

- **iPhone-Variante 1 – Bluefy** (Web-Bluetooth-Browser) – App Store
- **iPhone-Variante 2 – native App** (VenoraTuning.ipa, Installation über AltStore oder Sideloadly) – siehe Abschnitt 2b
- Server mit öffentlicher IP (`91.212.121.105`) und **DuckDNS-Domain `venoratuning.duckdns.org`** (nur für die Bluefy-/Web-Variante nötig; die native App läuft komplett offline)
- Ports **80** und **443** von außen offen (Firewall + ggf. Provider/Router)
- **HTTPS ist Pflicht:** Bluefy erlaubt Web Bluetooth nur in einem sicheren Kontext. `http://venoratuning.duckdns.org` funktioniert **nicht** – Apache (mod_md) bzw. Caddy besorgt das Let's-Encrypt-Zertifikat automatisch.

---

## 2. Schnellstart auf deinem Windows-Server (XAMPP-Apache)

Der Server `91.212.121.105` ist ein Windows-Server mit XAMPP-Apache (`C:\xampp\apache`, Dienst `Apache2.4`), auf dem bereits `unikatetweak.duckdns.org` per Let's Encrypt (`mod_md`) läuft. SSH gibt es dort nicht – der Zugang ist **Remote Desktop (RDP)**.

1. Per Remote Desktop auf den Server verbinden: `mstsc /v:91.212.121.105`
2. Im RDP-Fenster PowerShell öffnen, in den Projektordner wechseln (liegt der Ordner noch nicht auf dem Server, den Ordner `venoratuning` einfach per Copy & Paste ins RDP-Fenster kopieren) und ausführen:

```powershell
cd $HOME\Desktop\venoratuning
powershell -ExecutionPolicy Bypass -File .\deploy\setup-windows.ps1
```

Das Skript (benötigt Administratorrechte, fordert sie bei Bedarf per UAC an):

1. kopiert die statischen App-Dateien nach `C:\venoratuning\public` (ohne Tests/Deploy, mit `healthz.json`)
2. schreibt `C:\xampp\apache\conf\extra\venora-https.conf`:
   - HTTP → HTTPS Weiterleitung (ACME-Challenge bleibt erlaubt)
   - HTTPS-Vhost für `venoratuning.duckdns.org` mit Let's Encrypt über `mod_md` (Kontakt-E-Mail und Stammzertifikate werden aus `unikate-https.conf` übernommen)
   - Sicherheits-Header (CSP, `Permissions-Policy: bluetooth=(self)`, `nosniff`, …) und Cache-Regeln wie beim Python-Server
   - `/healthz` liefert `{"ok":true,"app":"venoratuning","version":"1.0.0"}`
3. sichert `httpd.conf`, hängt `Include conf/extra/venora-https.conf` an, prüft `httpd -t` (bei Fehler automatische Rücknahme)
4. startet den Dienst `Apache2.4` neu, wartet auf das Zertifikat und prüft `https://venoratuning.duckdns.org/healthz` lokal

Erneutes Ausführen aktualisiert die Dateien (gleiches Skript, z. B. nach einem Update). Voraussetzung: `unikate-https.conf` existiert (Kontakt-E-Mail für `mod_md`). Fehlt sie, `-MdEmail deine@mail.de` mitgeben.

**Prüfen** (von deinem PC oder iPhone):

```powershell
curl.exe -s https://venoratuning.duckdns.org/healthz
# {"ok":true,"app":"venoratuning","version":"1.0.0"}
```

Kommt kein Zertifikat: `C:\xampp\apache\logs\error.log` ansehen (Zeilen mit `md:`), prüfen ob `venoratuning.duckdns.org` auf `91.212.121.105` zeigt und Port 80/443 in der Windows-Firewall offen sind. Zum Zurücknehmen: `venora-https.conf` und die letzte `httpd.conf.vor-venora-*`-Sicherung wiederherstellen (oder `Include`-Zeile entfernen) und Apache neu starten.

---

## 2b. Native iOS-App (AltStore / Sideloadly) – ohne Bluefy

Weil Bluefy bei manchen iOS-Versionen GATT-Name (`0x2A00`) oder Benachrichtigungen nicht sauber liefert, gibt es dieselbe Oberfläche zusätzlich als **echte iOS-App** mit **CoreBluetooth** statt Web Bluetooth. Die App ist **komplett offline** (Web-App, Icons und die JS-Brücke liegen im App-Bundle) – kein Server, kein HTTPS, keine Domain nötig. Bluefy wird nicht mehr gebraucht.

### Installations-Website, IPA und AltStore-Quelle

Der Build läuft automatisch auf GitHub Actions (Ubuntu-Runner mit `clang`, iPhoneOS-SDK und `ld64.lld` – ganz ohne macOS/Xcode) und veröffentlicht die IPA im Release `ios-latest` sowie die Installations-Website auf GitHub Pages:

- **Installations-Website (auf dem iPhone in Safari öffnen):** **https://julianbauer623-droid.github.io/venoratuning/**
- **AltStore-Quell-URL (in AltStore Classic eingeben oder per Link öffnen):** **https://julianbauer623-droid.github.io/venoratuning/altstore.json**
  - In AltStore öffnen: `altstore-classic://source?url=https%3A%2F%2Fjulianbauer623-droid.github.io%2Fvenoratuning%2Faltstore.json`
  - IPA direkt in AltStore installieren: `altstore-classic://install?url=https%3A%2F%2Fjulianbauer623-droid.github.io%2Fvenoratuning%2FVenoraTuning.ipa`
  - SideStore: `sidestore://source?url=https%3A%2F%2Fjulianbauer623-droid.github.io%2Fvenoratuning%2Faltstore.json`
- **IPA direkt von der Website:** https://julianbauer623-droid.github.io/venoratuning/VenoraTuning.ipa
- **Release-Seite:** https://github.com/julianbauer623-droid/venoratuning/releases/tag/ios-latest · **Direkt-Download:** https://github.com/julianbauer623-droid/venoratuning/releases/download/ios-latest/VenoraTuning.ipa · **Paket für den Windows-Server:** https://github.com/julianbauer623-droid/venoratuning/releases/download/ios-latest/VenoraTuning-site-server.zip
- **Auf dem eigenen Windows-Server (nach dem Entpacken des Server-Pakets):** https://venoratuning.duckdns.org/ios/ · Quelle: https://venoratuning.duckdns.org/ios/altstore.json
- **Actions-Logs:** https://github.com/julianbauer623-droid/venoratuning/actions/workflows/build-ipa.yml (Build + Pages) und `deploy-pages.yml` (nur Website)

Die IPA ist **unsigniert** (arm64, Bundle-ID `org.venoratuning.app`, Anzeigename „VenoraTuning“, Mindest-iOS 15.0). Signiert wird sie erst auf deinem Gerät durch AltStore/SideStore/Sideloadly mit deiner Apple-ID. `altstore.json` ist eine AltStore-Classic-Quelle (kein AltStore-PAL-Marktplatz): Sie enthält Version, Build, Mindest-iOS, exakte IPA-Größe, Download-URL und die Bluetooth-Datenschutztexte aus `Info.plist` und wird bei jedem Build aus der frisch gebauten IPA erzeugt. Updates erscheinen in AltStore automatisch, sobald eine neue Version veröffentlicht wird.

### Installation mit AltStore (empfohlen)

1. **AltServer auf dem Windows-PC** installieren: https://altstore.io (bzw. `winget install --id AltStore.AltServer`). iTunes (Microsoft-Store-Version) und iCloud müssen installiert sein.
2. iPhone per **USB** anschließen, „Diesem Computer vertrauen“ tippen, AltServer im Infobereich (Taskleiste) starten und **„Install AltStore“ → dein iPhone → Apple-ID + Passwort** wählen. AltStore wird auf dem iPhone installiert (kostenlose Apple-ID genügt).
3. Auf dem iPhone: **Einstellungen → Allgemein → VPN & Geräteverwaltung → Entwickler-App „Apple Development: …“ → Vertrauen**.
4. **Am einfachsten:** Auf dem iPhone in Safari **https://julianbauer623-droid.github.io/venoratuning/** öffnen und **„In AltStore öffnen“** antippen (AltStore Classic 2.2+; fügt die Quelle hinzu, danach in AltStore auf **Install** tippen und Apple-ID bestätigen) – oder **„IPA direkt in AltStore installieren“**. Alternativ die Quell-URL `https://julianbauer623-droid.github.io/venoratuning/altstore.json` in AltStore unter **Browse → Sources → +** eingeben. Ohne Deep-Link: IPA herunterladen, aufs iPhone bringen (AirDrop, iCloud Drive, Dateien-App) und in AltStore **My Apps → +** auswählen.
5. AltStore meldet sich mit deiner Apple-ID an, signiert die App und installiert sie auf dem Home-Bildschirm. Beim ersten Start: **Bluetooth erlauben** (und die Frage nach lokalen Netzwerken ist optional).
6. Damit AltStore die App nach **7 Tagen** (Ablauf kostenloser Apple-IDs) automatisch erneuert, muss AltServer auf dem PC laufen und das iPhone im **gleichen WLAN** (oder per USB) erreichbar sein – AltStore verlängert dann im Hintergrund. Meldet AltStore **„AltServer could not be found“**, ist genau diese Verbindung gestört; die Website erklärt dann die Alternativen (SideStore oder Sideloadly).
7. **AltStore PAL** (EU-Variante über einen alternativen App-Marktplatz) unterstützt keine beliebigen unsignierten IPAs: Beim Hinzufügen der Quelle erscheint „One or more apps … are missing a marketplaceID. This most likely means they are not notarized“ (AltStore PAL verlangt für jedes App eine Apple-`marketplaceID`). Lösung: In AltStore PAL die App **AltStore Classic** installieren, dort die Quelle hinzufügen und die IPA signieren/installieren. AltStore Classic 2.3+ kann per **Remote AltServer** (Einstellungen → „Set up Remote AltServer…“) auch ohne eigenen PC installieren: iOS 17.4+, App **LocalDevVPN** aus dem App Store, auf iOS 27 mit On-Device-Pairing ganz ohne Rechner, auf älteren Versionen einmalig mit PC koppeln. Alternativ SideStore oder Sideloadly. Für **SideStore** (nach einmaliger PC-Einrichtung ohne PC nutzbar) bietet die Website ebenfalls einen Link auf dieselbe Quelle.

### Alternative: Sideloadly (Windows/Mac, ohne AltStore auf dem iPhone)

1. Sideloadly von https://sideloadly.io herunterladen, `VenoraTuning.ipa` hineinziehen, Apple-ID eintragen, **Start**.
2. Auf dem iPhone **Einstellungen → Allgemein → VPN & Geräteverwaltung** → Entwickler-App vertrauen.
3. Erneutes Signieren nach Ablauf manuell mit Sideloadly (AltStore macht das automatischer).

### Erste Schritte in der App

1. Roller einschalten, Bluetooth am iPhone an, **Segway-App vollständig schließen** (der Roller nimmt nur eine BLE-Verbindung gleichzeitig an).
2. VenoraTuning öffnen → Modell wählen → **„Mit Roller verbinden“** → in der App-eigenen Suche den Roller antippen (heißt oft `KickScooter` oder `E3…`).
3. Der Rest ist wie unten bei Bluefy beschrieben: Seriennummer & Pairing-Passwort bei Bedarf, Power-Knopf beim Pairing, echte Readback-Anzeige.

### Selbst bauen

- **Automatisch:** Jeder Push auf `main` mit Änderungen an `ios/**`, `docs/**`, `index.html`, `css/**`, `js/**` oder `assets/**` startet `.github/workflows/build-ipa.yml` (GitHub → Actions → „VenoraTuning iOS IPA“ → auch manuell per *Run workflow*). Der Workflow läuft auf `ubuntu-latest`, installiert bei Bedarf `clang`/`lld`/`zip` und ruft `bash ios/build_ipa.sh` auf. Das Skript baut mit `python3 ios/bundle_web.py` das iOS-Bundle (siehe unten), bettet `ios/VenoraTuning/bridge.js` per `python3 ios/gen_bridge.py` als ObjC-String ein, lädt einmalig das iPhoneOS-SDK 16.5 von `theos/sdks`, kompiliert die Objective-C-Quellen mit `clang` für `arm64-apple-ios15.0`, linkt unsigniert mit `ld64.lld`, packt `Payload/VenoraTuning.app` zur IPA und veröffentlicht sie im Release `ios-latest`. Danach baut `python3 ios/make_site.py` die Seite zweimal: für GitHub Pages (`site/`, Basis-URL `https://julianbauer623-droid.github.io/venoratuning`) und für den Windows-Server (`site-server/`, Basis-URL `https://venoratuning.duckdns.org/ios`). Beide enthalten `docs/` + IPA + frisch erzeugte `altstore.json`; `site/` wird über `actions/deploy-pages` veröffentlicht (Job `deploy-pages`), `site-server/` landet als `VenoraTuning-site-server.zip` im Release.
- **Nur Website aktualisieren (optional, manuell):** `.github/workflows/deploy-pages.yml` per *Run workflow* starten – lädt die aktuelle IPA aus dem Release `ios-latest` und baut daraus die Seite neu (ohne IPA-Build). Automatisch läuft die Website immer im Build-Workflow mit, damit es keine parallelen Pages-Deployments gibt.
- **Wichtig – ES-Module unter `file://`:** WKWebView führt bei `loadFileURL(...)` keine `<script type="module">`-Dateien aus (die Seite bliebe leer). `ios/bundle_web.py` zieht deshalb `crypto.js`, `protocol.js`, `ninebot.js`, `tuning.js` und `app.js` zu einer klassischen Datei `ios/web/js/app.bundle.js` zusammen (eine IIFE, `'use strict'`; kollidierende Top-Level-Namen wie `sleep`/`hex2` werden in späteren Dateien automatisch umbenannt) und verweist in `ios/web/index.html` auf dieses Bundle. `tests/ios-bundle-test.mjs` lädt `ios/web/index.html` in Headless-Chrome per `file://` und prüft Verbindung + Sport 32 über das Bundle.
- **Lokal bauen (Linux/WSL):** Voraussetzungen: `bash`, `python3`, `clang`, `ld64.lld` (Paket `lld`), `curl`, `tar`, `xz`, `zip`. Dann einfach `bash ios/build_ipa.sh` – das SDK wird automatisch nach `${RUNNER_TEMP:-/tmp}/venora-ios-sdk` geladen, die fertige IPA liegt unter `ios/build/VenoraTuning.ipa`. Auf macOS ist der GitHub-Actions-Workflow der einfachere Weg.
- **Aufbau:** `ios/VenoraTuning/VenoraTuningApp.m` (UIKit-Einstieg), `WebView.m` (WKWebView, lädt `web/index.html` aus dem Bundle, öffnet externe Links in Safari), `BluetoothBridge.h/.m` (CoreBluetooth: Suche, GATT, Read/Write/Notify, Trennung), `bridge.js` (stellt der Web-App `window.__VENORA_BLUETOOTH__` bereit und öffnet eine eigene Geräteauswahl; wird per `WKScriptMessageHandlerWithReply` „venoraBLE“ mit der ObjC-Brücke verbunden), `ios/bundle_web.py` (baut `ios/web/`), `AppIcon60x60@2x.png`/`@3x.png` (App-Icon), `Info.plist`. `ios/web/` wird erzeugt und ist deshalb nicht im Git; `GeneratedBridgeScript.h/.m` werden erzeugt und mit eingecheckt (CI prüft die Synchronität).

### Windows-Server (DuckDNS) aktualisieren

Der bestehende Server (`91.212.121.105`, XAMPP-Apache, `C:\venoratuning\public`) wird per **Remotedesktop (RDP)** gewartet; auf diesem PC ist die RDP-Verbindung bereits gespeichert (`mstsc` → `91.212.121.105` → Anmeldedaten aus Windows). Die Website unter `https://venoratuning.duckdns.org` wird **nicht** automatisch von GitHub aktualisiert – dorthin müssen die Dateien einmal kopiert werden.

**Variante A – nur aktualisieren (ohne Admin, ca. 2 Minuten):**

1. Auf dem PC herunterladen:
   - Server-Paket: https://github.com/julianbauer623-droid/venoratuning/releases/download/ios-latest/VenoraTuning-site-server.zip
   - Aktuelle App-Dateien aus dem Repository (auf dem PC liegt der Ordner `C:\Users\User\Desktop\venoratuning` bereits): `index.html`, `offline.html`, `sw.js`, `manifest.webmanifest`, `css\`, `js\`, `assets\`
2. Per RDP auf dem Server anmelden und die Dateien dorthin kopieren (z. B. Laufwerkfreigabe in `mstsc` → **Lokale Ressourcen → Weitere → Laufwerke**, dann erscheint der PC als `\\tsclient\C`).
3. Auf dem Server in PowerShell (kein Admin nötig):
   ```powershell
   $pub = 'C:\venoratuning\public'
   # 1) Installations-Website nach C:\venoratuning\public\ios entpacken
   New-Item -ItemType Directory -Force "$pub\ios" | Out-Null
   Expand-Archive -LiteralPath '\\tsclient\C\Users\User\Downloads\VenoraTuning-site-server.zip' -DestinationPath "$pub\ios" -Force
   # 2) Web-App aktualisieren
   $src = '\\tsclient\C\Users\User\Desktop\venoratuning'
   Copy-Item "$src\index.html","$src\offline.html","$src\sw.js","$src\manifest.webmanifest" $pub -Force
   foreach ($d in 'css','js','assets') { Copy-Item "$src\$d" $pub -Recurse -Force }
   Get-ChildItem "$pub\ios" | Select-Object Name,Length
   ```
4. Prüfen: `https://venoratuning.duckdns.org/ios/` und `https://venoratuning.duckdns.org/ios/altstore.json` aufrufen. Falls Apache die neuen Dateien nicht zeigt: Apache-Dienst im Dienstemanager (`services.msc` → `Apache2.4`) neu starten.

**Variante B – komplettes Setup-Skript (als Administrator, richtet auch Apache neu ein):**

Wenn das Projekt auf dem Server liegt (oder per `git clone https://github.com/julianbauer623-droid/venoratuning.git` dorthin geholt wurde):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\setup-windows.ps1
```

Das Skript kopiert die Web-App nach `C:\venoratuning\public`, lädt automatisch `VenoraTuning-site-server.zip` aus dem Release `ios-latest` und entpackt es nach `C:\venoratuning\public\ios`, schreibt die Apache-Konfiguration (`venora-https.conf`, CSP `default-src 'self'` erlaubt `/ios` automatisch mit), prüft `httpd -t`, startet Apache neu und testet `/healthz`. Liegt die ZIP schon lokal: `-SiteZip 'C:\Pfad\VenoraTuning-site-server.zip'` anhängen. Hinweis: Das Skript ersetzt `C:\venoratuning\public` komplett – der Ordner `ios` wird dabei neu aus dem Release-Paket befüllt.

**Aktualisierung in Kurzform:** Immer wenn du auf dem PC `git push` machst und der GitHub-Actions-Build grün ist, sind GitHub Pages **und** das Server-Paket im Release aktuell. Für den DuckDNS-Server die ZIP herunterladen, nach `C:\venoratuning\public\ios` entpacken und die App-Dateien aktualisieren (Variante A) – oder Variante B auf dem Server ausführen.

**Grenzen:** Die IPA ist unsigniert und nur für dein eigenes Gerät gedacht (kein App Store, kein TestFlight). Kostenlose Apple-IDs laufen nach 7 Tagen ab, wenn AltServer nicht erneuert. Die App nutzt dieselbe Protokoll- und Krypto-Schicht wie die Web-Version – es gelten dieselben technischen und rechtlichen Hinweise (nur Privatgelände; ABE/Versicherungsschutz). Der Unterschied zur Web-Version ist die Bluetooth-Anbindung: CoreBluetooth liefert GATT-Dienste, Namen und Benachrichtigungen zuverlässiger als Bluefy, und die App braucht weder HTTPS noch Server.

---

## 3. Alternative: Linux-Server mit Caddy + systemd

Für einen **Linux-Server (Ubuntu/Debian) mit SSH**. Auf dem vorhandenen Windows-Server nicht nötig (siehe Abschnitt 2).

### 3.1 Dateien hochladen und einrichten (Windows PowerShell, aus diesem Ordner)

**Ein Befehl – empfohlen** (packt alles, lädt es hoch und richtet den Server ein):

```powershell
.\deploy\deploy.ps1                       # Ersteinrichtung: Caddy + systemd (Let's Encrypt automatisch)
.\deploy\deploy.ps1 -Docker               # stattdessen Docker Compose
.\deploy\deploy.ps1 -DuckDnsToken "dein-token"   # inkl. DuckDNS-Auto-Update
```

Voraussetzungen: Windows 10 1803+ / 11 (`tar.exe`, `ssh`, `scp` sind enthalten), SSH-Zugang als `root` (Key oder Passwort).
`deploy.ps1` lädt nur die nötigen Dateien hoch (ohne Tests/Screenshots) und führt auf dem Server `deploy/setup-ubuntu.sh` aus.
Zum Aktualisieren später: `.\deploy\deploy.ps1 -Mode update`.

**Manuell (falls du kein PowerShell nutzen willst):**

```powershell
scp -r .\index.html .\offline.html .\sw.js .\manifest.webmanifest .\server.py .\css .\js .\assets .\Caddyfile .\docker-compose.yml .\deploy root@91.212.121.105:/opt/venoratuning-src/
```

Alternativ per Git: Repository pushen und auf dem Server `git clone <repo> /opt/venoratuning-src` ausführen.

### 3.2 Einrichten (SSH, manuell)

```bash
ssh root@91.212.121.105
cd /opt/venoratuning-src
sudo bash deploy/setup-ubuntu.sh
```

Das Skript:

1. installiert bei Bedarf Python 3, curl, rsync und **Caddy**
2. kopiert nur die öffentlichen Dateien nach `/opt/venoratuning`
3. legt den systemd-Dienst `venoratuning.service` an (bindet an `127.0.0.1:3000`, gehärtet, Autostart)
4. schreibt die Caddyfile und startet Caddy (Let's Encrypt + HTTP→HTTPS-Redirect automatisch)
5. öffnet – falls UFW aktiv ist – Ports 80/443
6. optional: DuckDNS-Auto-Update, wenn `DUCKDNS_TOKEN` gesetzt ist:

```bash
DUCKDNS_TOKEN=dein-token sudo -E bash deploy/setup-ubuntu.sh
```

### 3.3 Prüfen

```bash
curl -fsS https://venoratuning.duckdns.org/healthz
# {"ok":true,"app":"venoratuning","version":"1.0.0"}
curl -fsSI https://venoratuning.duckdns.org/ | head -n 1
# HTTP/2 200
```

Kommt kein Zertifikat zustande: Prüfe, ob `venoratuning.duckdns.org` auf `91.212.121.105` zeigt (`nslookup venoratuning.duckdns.org`) und Ports **80/tcp + 443/tcp (und 443/udp)** von außen offen sind.

Dann auf dem iPhone **in Bluefy** öffnen: **`https://venoratuning.duckdns.org`**

---

## 4. Alternative: Docker Compose (Linux)

```bash
cd /opt/venoratuning-src
sudo bash deploy/setup-ubuntu.sh --docker
```

- Startet zwei Container: `venoratuning-app` (Python, read-only, Port 3000 intern) und `venoratuning-caddy` (Ports 80/443, Let's Encrypt).
- Logs: `cd /opt/venoratuning && docker compose logs -f --tail=80`

## 5. Alternative: Nginx + Certbot (Linux, statt Caddy)

Wenn auf dem Server bereits Nginx läuft:

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx
sudo mkdir -p /opt/venoratuning
sudo cp -r index.html offline.html sw.js manifest.webmanifest css js assets /opt/venoratuning/
sudo cp deploy/nginx/venoratuning.conf /etc/nginx/sites-available/venoratuning.conf
sudo ln -sf /etc/nginx/sites-available/venoratuning.conf /etc/nginx/sites-enabled/venoratuning.conf
sudo certbot --nginx -d venoratuning.duckdns.org
sudo nginx -t && sudo systemctl reload nginx
```

Nginx liefert die Dateien direkt aus `/opt/venoratuning` aus (kein Python-Prozess nötig). Die Sicherheits-Header und der `/healthz`-Endpunkt sind in der Konfiguration enthalten.

---

## 6. Updates einspielen

**Windows-Server (XAMPP):** neue/geänderte Projektdateien auf den Server bringen (RDP Copy & Paste oder Netzwerkfreigabe) und dort erneut ausführen:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\setup-windows.ps1
```

**Linux-Server (Caddy):**

```powershell
.\deploy\deploy.ps1 -Mode update
```

Oder manuell: neue Dateien hochladen (wie 2.1), dann:

```bash
ssh root@91.212.121.105 "cd /opt/venoratuning-src && sudo bash deploy/update.sh"
```

`update.sh` erkennt automatisch, ob nativ oder Docker Compose im Einsatz ist, kopiert die Dateien aus und startet den Dienst neu (inkl. Health-Check).
Der Service Worker (`sw.js`, Cache `venora-tuning-v1.3.1`) nutzt Network-First für die Seite – nach dem Update einfach in Bluefy neu laden.

---

## 7. Bedienung in Bluefy (iPhone)

1. Roller einschalten, Bluetooth am iPhone aktivieren.
2. **Offizielle Segway-App vollständig schließen** (BLE kann nur eine Verbindung gleichzeitig halten).
3. In Bluefy `https://venoratuning.duckdns.org` öffnen (oder QR-Code aus der App/README scannen).
4. Modell wählen: **E3** oder **E3 Pro**.
5. **„Mit Roller verbinden“** tippen → in der Bluefy-Geräteauswahl den Roller wählen (Namen wie `E3…` / `E3 Pro…` / Seriennummernpräfix oder – bei neueren Modellen – generisch **`KickScooter`**).
6. Beim ersten Pairing fordert die App auf: **Power-Knopf am Roller EINMAL kurz drücken**. Das Overlay zeigt einen Countdown; sobald der Roller bestätigt, schließt es sich automatisch. Der Pairing-Schlüssel wird für dieses iPhone gespeichert – beim nächsten Mal geht es ohne Knopfdruck.
7. Aktionen:
   - **Roller entsperren:** sendet Unlock `0x71`. Viele E3 starten danach neu und trennen BLE – die App wartet und verbindet sich automatisch wieder.
   - **Sport · 32 km/h prüfen:** ist der Sport-Modus nicht aktiv, erscheint ein Hinweis: Power-Knopf **zweimal kurz** drücken, bis **„S“** im Display leuchtet, dann **„Erneut prüfen“**. Bei US-Region (`1TEK`/`1TEF`) bestätigt die App „32 km/h über US-Region aktiv“ ohne Schreibzugriff; bei DE/EU versucht sie `0x64` (S-Gang-Limit), `0x6F` (GearSR) und `0x94` (MaxSpeed) und meldet ehrlich „nicht bestätigt“, wenn die Firmware die schreibgeschützten Register ignoriert. Unplausible Rohwerte (z. B. `0x6F = 5632`) werden bei der Einheitenerkennung ignoriert.
   - **Region / Seriennummer:** Ziel-Präfix wählen, Vorschau prüfen, bestätigen. Jeder der vier Schreibwege (ESC `cmd 0x03`, ESC `cmd 0x02`, VCU `s_cmd 0x18`, ESC `s_cmd 0x18`) wird einzeln mit Readback geprüft und im Protokoll aufgeführt. Schlägt alles fehl, bleibt die SN unverändert.
8. Optional **App-Key-Modus** (Diagnose → App-Key): Wenn du den 16-Byte-Schlüssel `<SERIAL>_decrypt` aus einem iPhone-Backup hast, kannst du dich wie die offizielle App verbinden (Quelle `0x3E`, kein PING, kein Power-Knopf). Der Schlüssel bleibt lokal auf dem iPhone (localStorage).

### Tipps bei Verbindungsproblemen

| Problem | Lösung |
|---|---|
| „Kein Web Bluetooth“ / roter Banner | Seite ist nicht über HTTPS geladen → `https://venoratuning.duckdns.org` in Bluefy öffnen |
| Roller erscheint nicht in der Auswahl | Roller eingeschaltet? Segway-App geschlossen? Bluetooth an? Einmal Bluetooth aus/an oder Roller neu starten |
| Verbindung bricht sofort ab | Andere App hält BLE-Verbindung – alle anderen Apps (auch Segway im Hintergrund) schließen |
| Pairing-Overlay läuft ab | Erneut verbinden und den Power-Knopf **während** des Countdowns einmal drücken |
| Unlock: Verbindung weg | Normal bei E3 (Neustart) – App verbindet automatisch wieder; sonst nach ~10 s erneut verbinden |
| SN-Schreiben schlägt fehl | Firmware/VCU lehnt es ab – das ist das ehrliche Ergebnis, kein Fehler des Tools. Nichts wurde dauerhaft verändert |
| 32 km/h werden nicht erreicht | Die BLE-Geschwindigkeitsregister sind schreibgeschützt; US-Seriennummer (`1TEK`/`1TEF`) per ST-Link schreiben, Roller neu starten, Sport-Modus wählen und „Sport · 32 km/h prüfen“ ausführen |
| Gerät heißt `KickScooter` und antwortet auf nichts | Bei neueren Modellen (E3 / E3 Pro) ist der Handshake-Schlüssel die **Seriennummer** aus dem GATT-Namen `0x2A00`, nicht der Werbename. Die App liest sie automatisch; schlägt das Lesen fehl (Log: „GATT-Name (0x2A00) nicht lesbar“), Seriennummer im Bereich **Seriennummer & Pairing-Passwort** eintragen (14 Zeichen, aus der Segway-App oder vom Typenschild) und erneut verbinden. |
| „Der Roller nimmt kein neues Pairing an“ / „noch an einen anderen Client gekoppelt“ | Der Roller ist noch mit der Segway-App gekoppelt. Entweder in der Segway-App entkoppeln (Gerät entfernen) und erneut verbinden, oder das vorhandene Pairing-Passwort (Datei `<SERIAL>_decrypt` aus dem iPhone-Backup, 16 Byte hex/Base64) im Bereich **Seriennummer & Pairing-Passwort** eintragen. |
| Verbindung klappt nur mit Seriennummer-Eingabe | Normal, wenn der GATT-Name nicht lesbar ist. Sobald die Seriennummer einmal gelesen oder eingegeben wurde, merkt sich die App sie für dieses iPhone. |

---

## 8. Lokal testen

Voraussetzungen: Python 3.9+ (Server, Tests), Node 20+ (Unit- und E2E-Tests; nutzt eingebautes `WebSocket`), Chrome oder Edge (für den E2E-Test).

```bash
python server.py                     # http://127.0.0.1:3000 (HTTP nur lokal; Bluefy braucht HTTPS!)
node tests/node-tests.mjs            # Krypto-Vektoren (NIST/RFC + Node-crypto-Orakel), Protokoll-Helfer,
                                     # kompletter Ablauf gegen den Mock-Roller (klassisch, Encryption2 Gen2/Gen3)
node tests/bridge-tests.mjs          # native iOS-Brücke (ios/VenoraTuning/bridge.js): Geräteauswahl, GATT,
                                     # Read/Write/Notify, Trennungs-Events, Fehlerweitergabe
node tests/ios-bundle-test.mjs       # iOS-Bundle (ios/bundle_web.py) unter echtem file:// in Headless-Chrome:
                                     # klassisches app.bundle.js, App-Modus, Verbindung + Sport 32 mit Readback
node tests/site-tests.mjs            # Installations-Website (docs/ + ios/make_site.py): altstore.json, Deep-Links,
                                     # IPA-Download, Metadaten, iPhone-/Desktop-Layout, Kopieren-Button
python tests/cross-check-crypto.py   # optional: Abgleich gegen Referenz-Implementierungen (Temp-Repos nötig)
node tests/e2e.mjs                   # Headless-Chrome-E2E: echte UI wie in Bluefy (iPhone-Viewport),
                                     # Mock-Roller injiziert, 20 Screenshots in tests/screenshots/
```

Der E2E-Test startet `server.py` auf Port `4173` und Chrome headless mit CDP (Port `9333`); Pfade zu Chrome/Python lassen sich per `CHROME_PATH` / `PYTHON` überschreiben.
Getestet werden: Umgebungsbanner (Bluefy / anderer Browser / kein Web Bluetooth), Pairing-Overlay mit Power-Knopf, Dashboard-Telemetrie, Sport-Modus-Gate, Sport 32 km/h inkl. Readback, Unlock mit Neustart + Auto-Reconnect, SN-Regionstest (Stock lehnt ehrlich ab; Simulant akzeptiert + Original wiederherstellen), Raw-Diagnose, Encryption2 Gen3/Gen2, der E3-Fall (Werbename „KickScooter“, GATT-Name nicht lesbar, manuelle Seriennummer, Gen3 über NUS) und der **native App-Modus** (`?app=1`: kein Bluefy-Hinweis, kein HTTPS-Zwang, Verbindung + Sport 32 über die Brücke).
`ios/gen_bridge.py` erzeugt aus `ios/VenoraTuning/bridge.js` die eingebettete `GeneratedBridgeScript.h/.m`; `tests/bridge-tests.mjs` prüft, dass beide synchron sind.

Hinweis: Auf dem Desktop-Browser (Chrome/Edge) funktioniert Web Bluetooth auch über `http://localhost` – damit lässt sich die UI ohne HTTPS testen. Auf dem iPhone ist Bluefy mit HTTPS Pflicht.
Der Server liefert im Betrieb **keine** Testdateien aus (`/tests/…` → 404).

### Projektstruktur

```
index.html, offline.html, sw.js, manifest.webmanifest
css/style.css
js/crypto.js      AES-128-ECB, SHA-1, SHA-256, Byte-Helfer (pure JS, NIST-geprüft)
js/protocol.js    NinebotCrypto (klassisch) + Encryption2, E3-Registerkarte, SN-/Region-Helfer
js/ninebot.js     Web-Bluetooth-Transport + NinebotSession (Handshake, Read/Write + Readback, Reconnect)
js/tuning.js      Unlock, Sport 32 km/h, Telemetrie, SN-Schreiben (alles mit Verifikation)
js/app.js         UI-Logik, Bluefy-Erkennung, Pairing-Overlay, Dashboard, Log
assets/           Icons + QR-Code
server.py         abhängigkeitsfreier statischer Server (nur öffentliche Dateien, CSP-Header, /healthz)
Caddyfile         Caddy-Konfiguration (Let's Encrypt, HTTP→HTTPS)
docker-compose.yml, deploy/Dockerfile, deploy/Caddyfile.docker
deploy/setup-ubuntu.sh, deploy/update.sh, deploy/nginx/venoratuning.conf
deploy/setup-windows.ps1  Einrichtung auf Windows/XAMPP-Apache (RDP, mod_md/Let's Encrypt)
deploy/deploy.ps1         Linux-Helfer: packen, per SSH hochladen, einrichten/aktualisieren
tests/node-tests.mjs        Krypto- & Integrationstests (Node, ohne Abhängigkeiten)
tests/bridge-tests.mjs      Tests der nativen iOS-Brücke (bridge.js in Sandbox + Fake-Native)
tests/ios-bundle-test.mjs   iOS-Bundle (ios/web/) unter file:// in Headless-Chrome
tests/site-tests.mjs        Installations-Website: altstore.json, Deep-Links, IPA-Download, Layout, Kopieren
tests/e2e.mjs               Browser-E2E (Headless Chrome + CDP, echte UI + Mock-Roller)
ios/                        native iOS-App (Objective-C: WKWebView + CoreBluetooth), App-Icon, build_ipa.sh,
                            bundle_web.py, gen_bridge.py, make_site.py (docs/ + IPA → site/ + altstore.json)
docs/                       Installations-Website (index.html mit URL-Platzhaltern, style.css, app.js, Icons, header.png)
deploy/setup-windows.ps1    Windows/XAMPP-Server: Web-App + /ios-Website (aus Release-ZIP) + Apache-Konfiguration
.github/workflows/build-ipa.yml  baut die IPA auf Ubuntu (clang + iPhoneOS-SDK), veröffentlicht Release ios-latest und GitHub Pages
.github/workflows/deploy-pages.yml  veröffentlicht nur die Website neu (IPA aus Release ios-latest)
tests/mock-ble-runtime.js   Web-Bluetooth-Mock (nur Tests, wird nie ausgeliefert)
tests/cross-check-crypto.py Referenz-Abgleich (Python + PyCryptodome)
tools/make_assets.py        erzeugt Icons & QR-Code neu
```

### Protokoll- & Sicherheitsdetails

- **Klassisches NinebotCrypto** (primär, Nordic UART `6e400001-b5a3-f393-e0a9-e50e24dcca9e`): 1:1-Portierung der Referenz `NbCrypto` (`5A A5`, CRC16 `~sum`, AES-CTR-artiger Zähler mit MAC, `it`-Zähler). Jeder Frame geht als **ein** GATT-Write ohne Response raus (E2/E3-Eigenheit: geteilte Frames werden verworfen).
- **Encryption2** (Ninebot Custom Service `6e400001-0000-0000-006e-696e65626f74` oder Nordic UART): Gen3 (`5A B5`) und Gen2 (`5A A5`), AES-CTR + CBC-MAC, Passwortableitung wie in der App (Java-LCG + SHA-256). Schlüssel ist der GATT-Gerätename (`0x2A00`, bei neueren Modellen die Seriennummer) bzw. die manuell eingegebene Seriennummer; bei generischem Werbenamen („KickScooter“) oder nur einem Service probiert die App zuerst die Encryption2-Pfade (Gen3/Gen2 × Board `0x04`/`0x21` × Write ohne/mit Antwort).
- **Pairing-Ablauf Encryption2:** `PRE_COMM` → `SET_PWD` (Power-Knopf bestätigen, Timeout) → `AUTH`. Meldet `PRE_COMM` bereits ein gespeichertes Pairing (`Index ≠ 0`), wird direkt `AUTH` mit dem bekannten Passwort (Eingabe / gespeichert / App-Key) versucht; ohne bekanntes Passwort folgt ein ehrlicher Hinweis, dass der Roller noch an einen anderen Client gekoppelt ist. Antwortet ein Modell nicht auf `AUTH`, wird `SET_PWD` mit demselben Passwort nachgesendet und `AUTH` wiederholt (Referenz: `ha-ninebot` `protocol_v2.py`).
- **RX** puffert Notifications, sucht `5A A5`/`5A B5`, prüft Länge `LEN+13` und MAC/Checksumme, bevor der Zählerstand übernommen wird; eigene Echos werden gefiltert.
- **Krypto-Abgleich:** `tests/cross-check-crypto.py` vergleicht die JS-Implementierung bidirektional mit den Python-Referenzen (232 Vektorprüfungen, 80 Klassik- und 100 Encryption2-Frames in Gegenrichtung).
- **Server:** liefert nur `/`, `/index.html`, `/css/*`, `/js/*`, `/assets/*`, `/sw.js`, `/manifest.webmanifest`, `/offline.html`, `/healthz`; alles andere (Tests, Deploy-Skripte, README, `.git`) ist 404. Strenge CSP ohne Inline-Skripte, `nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` nur Bluetooth für selbst.

### Bekannte Grenzen (ohne Gewähr)

- **Kein physischer E3/E3 Pro zum Testen verfügbar:** Die Protokoll- und Krypto-Schicht ist byte-genau gegen die Referenzen geprüft und der komplette Ablauf wird in einem E2E-Browsertest mit simuliertem Roller getestet. Ob deine Firmware-Version die Register/Schreibwege genauso akzeptiert, zeigt die App dir durch ehrliche Readbacks.
- **Modus-Umschaltung:** Der E3 erlaubt kein Schreiben von `0x75` (nur lesen) – Sport wird am Roller per Doppeldruck auf den Power-Knopf gewählt und von der App verifiziert.
- **Unlock-Bestätigung:** E3 quittiert `0x71` nicht per ACK; die App erkennt einen Neustart und verbindet automatisch neu. Ob das Schloss offen ist, siehst du am Fahrzeug.
- **Regionssperre / 32 km/h:** Die E3/E3-Pro-Geschwindigkeitsregister (`0x64`, `0x6F`, `0x6D`, `0x94`) sind per BLE schreibgeschützt – Schreibversuche werden von der Firmware ignoriert und ehrlich als „nicht bestätigt“ gemeldet. Die 32 km/h kommen aus der US-Region der Seriennummer: **E3 `1TEK…`**, **E3 Pro `1TEF…`** (community-bestätigt über TorqueFlasher; die früheren Testpräfixe `1TEU`/`1TEA` waren falsch). Die Region wird per ST-Link (z. B. TorqueFlasher) geschrieben; danach Roller neu starten, Sport-Modus wählen und in VenoraTuning **„Sport · 32 km/h prüfen“** ausführen. Bei aktiver US-Region meldet die App „32 km/h über US-Region aktiv“ (ohne BLE-Schreibzugriff); bei DE/EU bleibt es bei der ehrlichen Fehlermeldung mit Hinweis auf `1TEK`/`1TEF`.
- **Bluefy-Web-Bluetooth:** `requestDevice` wird direkt im Tap-Handler aufgerufen; die Geräteauswahl muss in Bluefy bestätigt werden. iOS kann Verbindungen im Hintergrund trennen – die App verbindet sich auf Wunsch automatisch neu.
- **GATT-Name `0x2A00` in Bluefy:** Manche iOS/Bluefy-Versionen verweigern das Lesen von `0x2A00` oder liefern einen leeren Wert. Die App protokolliert den Fehler dann im Log („GATT-Name (0x2A00) nicht lesbar“) und nutzt ersatzweise die manuell eingegebene Seriennummer. Weitere Protokoll-/Firmware-Generationen (Encryption3, Dashboard-only-Modelle) werden nicht unterstützt.
- **E3 / E3 Pro verbinden:** Die native iOS-App sucht absichtlich ohne UUID-Filter (E3 / E3 Pro senden ihre 128-Bit-Service-UUIDs nicht zuverlässig im Advertisement) und entdeckt alle GATT-Dienste; Rollernamen wie `KickScooter` / `E3…` werden in der Liste zuerst sortiert. In Bluefy liefert `getPrimaryServices()` auf manchen iOS-Versionen nicht alle Dienste – `js/ninebot.js` fragt fehlende Dienste deshalb gezielt per `getPrimaryService(uuid)` nach. Wenn der Handshake scheitert: Segway-App vollständig schließen, 14-stellige Seriennummer im Bereich „Seriennummer & Pairing-Passwort“ eintragen und beim Pairing-Fenster den Power-Knopf drücken.
- **Zero Start / Motor start speed (`0x7F`):** Die App liest `0x7F` (2 Byte) und schreibt den Zielwert per `writeNR`, danach folgt ein frischer Readback. `0x7F = 32` entspricht 3,2 km/h; `0` ist der Zero-Start-Versuch. Ob die E3-Stock-Firmware `0` oder Werte unter der Mindest-Startgeschwindigkeit akzeptiert, ist unbekannt und wird ausschließlich über den Readback beurteilt – lehnt der Roller ab, bleibt der alte Wert erhalten und die App meldet „nicht übernommen“.
- **Dashboard / Custom Display:** Das E3-/E3-Pro-Dashboard ist ein festes LED-Segment-Display mit vorgegebenen Icons/Farben (Rot nur bei niedrigem Akkustand). Eine Farb-/Logo-/Startbild-Änderung über BLE ist dafür nicht vorgesehen; die Protokolldoku listet keine Logo-/Theme-Register. Solche Custom-Displays (z. B. ZunoX) betreffen TFT-Modelle wie den Max G3 und basieren auf angepasster Dashboard-Firmware. Der E3 Pro hat lediglich ein 256-Farben-RGB-Ambientelicht unter dem Trittbrett, das die offizielle Segway Mobility App über „Light Effect“ steuert; die Register `0x7A` (`lightMode`) und `0x8D` (`ledModel`) sind dokumentiert, ihre Wertetabellen aber nicht – VenoraTuning schreibt sie deshalb nicht blind. Die SHFW-Beta für E3/E3 Pro ändert ggf. angezeigte Fahrwerte, ersetzt aber keinen Boot-Logo-/Farb-Custom-Display und erfordert ST-Link/Umbau.
