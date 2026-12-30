# ============================================================================
# VenoraTuning - Einrichtung auf einem Windows-Server mit XAMPP-Apache
#
#   Auf dem SERVER (per RDP) in einer PowerShell "Als Administrator" ausfuehren:
#       powershell -ExecutionPolicy Bypass -File .\deploy\setup-windows.ps1
#
# Was passiert?
#   1. Kopiert die statische App nach C:\venoratuning\public (ohne Tests/Deploy).
#   2. Legt C:\xampp\apache\conf\extra\venora-https.conf an:
#        - HTTP -> HTTPS Weiterleitung (ACME-Pruefung bleibt erlaubt)
#        - HTTPS-Vhost mit Let's Encrypt (mod_md, wie bei unikatetweak.duckdns.org)
#        - /healthz liefert healthz.json, Sicherheits-Header + Cache-Regeln
#   3. Testet die Apache-Konfiguration (httpd -t), startet Apache neu und
#      wartet auf das neue Zertifikat.
#   4. Prueft https://venoratuning.duckdns.org/healthz lokal.
#
# Erneutes Ausfuehren aktualisiert die Dateien (z. B. nach einem Update).
# Voraussetzung: Apache laeuft als Dienst "Apache2.4", unikate-https.conf
# (mod_md + Kontakt + Stammzertifikate) ist vorhanden und Port 80/443 sind offen.
# ============================================================================
param(
  [string]$Domain = 'venoratuning.duckdns.org',
  [string]$Target = 'C:\venoratuning\public',
  [string]$Apache = 'C:\xampp\apache',
  [string]$Service = 'Apache2.4',
  [string]$MdEmail = '',
  [string]$SiteZip = ''
)

$ErrorActionPreference = 'Stop'

# --- Administratorrechte sicherstellen (sonst neu mit UAC starten) ----------
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Administratorrechte werden angefordert (bitte UAC bestaetigen) ...'
  $psArgs = "-NoProfile -NoExit -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $psArgs
  exit 0
}

$log = New-Object Collections.Generic.List[string]
function Write-Step([string]$text) {
  $log.Add($text)
  Write-Host $text
}
function Exit-Setup([int]$code) {
  try { $log -join "`r`n" | Set-Clipboard } catch { }
  exit $code
}

try {
  if ($Domain -notmatch '^[a-zA-Z0-9.-]+$') { throw 'Ungueltige Domain.' }

  $src = Split-Path -Parent $PSScriptRoot
  $httpd = Join-Path $Apache 'bin\httpd.exe'
  $conf = Join-Path $Apache 'conf\httpd.conf'
  $extra = Join-Path $Apache 'conf\extra\venora-https.conf'
  $baseConf = Join-Path $Apache 'conf\extra\unikate-https.conf'
  if (-not (Test-Path $httpd)) { throw "Apache nicht gefunden: $httpd" }
  if (-not (Test-Path $conf)) { throw "Apache-Konfiguration nicht gefunden: $conf" }
  if (-not (Test-Path (Join-Path $src 'index.html'))) { throw "Projektdateien nicht gefunden in $src" }

  # --- mod_md-Grundeinstellungen (Kontakt, Stammzertifikate) von der bestehenden Konfiguration uebernehmen
  $mdEmail = $MdEmail
  $mdCa = $null
  $mdGlobalsAlready = $false
  if (Test-Path $baseConf) {
    $baseText = [IO.File]::ReadAllText($baseConf)
    $m1 = [regex]::Match($baseText, '(?m)^\s*MDContactEmail\s+(\S+)')
    if ($m1.Success) {
      $mdGlobalsAlready = $true
      if (-not $mdEmail) { $mdEmail = $m1.Groups[1].Value }
    }
    $m2 = [regex]::Match($baseText, '(?m)^\s*MDCACertificateFile\s+"?([^"\r\n]+)"?')
    if ($m2.Success) { $mdCa = $m2.Groups[1].Value.Trim() }
  }
  # Grundeinstellungen von mod_md stehen global in unikate-https.conf. Fehlen sie dort,
  # werden sie in unsere Datei geschrieben (dann ist -MdEmail noetig).
  $mdGlobals = ''
  if (-not $mdGlobalsAlready) {
    if (-not $MdEmail) {
      throw "MDContactEmail nicht in $baseConf gefunden. Bitte mit -MdEmail deine@mail.de erneut ausfuehren."
    }
    if (-not $mdCa -or -not (Test-Path $mdCa)) {
      $mdCa = Join-Path $Apache 'bin\curl-ca-bundle.crt'
      if (-not (Test-Path $mdCa)) { throw 'Keine Stammzertifikate (curl-ca-bundle.crt) in XAMPP gefunden.' }
    }
    $mdCaFwd = ($mdCa -replace '\\', '/')
    $mdGlobals = "MDContactEmail $MdEmail`r`nMDCertificateAgreement accepted`r`nMDCACertificateFile `"$mdCaFwd`"`r`n"
  }

  # --- 1. Dateien kopieren -------------------------------------------------
  if ($Target -match '^[A-Za-z]:\\?$') { throw "Ungueltiges Ziel: $Target" }
  Write-Step "Quelle: $src"
  Write-Step "Ziel  : $Target"
  if (Test-Path $Target) { Remove-Item -LiteralPath $Target -Recurse -Force }
  New-Item -ItemType Directory -Force $Target | Out-Null
  foreach ($name in 'index.html', 'offline.html', 'sw.js', 'manifest.webmanifest') {
    $p = Join-Path $src $name
    if (-not (Test-Path $p)) { throw "Datei fehlt: $p" }
    Copy-Item -LiteralPath $p -Destination $Target -Force
  }
  foreach ($dir in 'css', 'js', 'assets') {
    $p = Join-Path $src $dir
    if (-not (Test-Path $p)) { throw "Ordner fehlt: $p" }
    Copy-Item -LiteralPath $p -Destination $Target -Recurse -Force
  }

  # --- 1b. Installations-Website unter /ios (AltStore-Quelle, Deep-Links, IPA-Download) ----
  # Quelle: -SiteZip <pfad>, lokaler Ordner ios-site/ im Projekt oder automatischer Download
  # des Release-Pakets "VenoraTuning-site-server.zip" von GitHub.
  $siteTarget = Join-Path $Target 'ios'
  $siteReady = $false
  if (-not $SiteZip) {
    $localSite = Join-Path $src 'ios-site'
    if (Test-Path (Join-Path $localSite 'index.html')) {
      New-Item -ItemType Directory -Force $siteTarget | Out-Null
      Copy-Item -Path (Join-Path $localSite '*') -Destination $siteTarget -Recurse -Force
      $siteReady = $true
    }
  } elseif (Test-Path $SiteZip) {
    Expand-Archive -LiteralPath $SiteZip -DestinationPath $siteTarget -Force
    $siteReady = $true
  } else {
    throw "Site-Paket nicht gefunden: $SiteZip"
  }
  if (-not $siteReady) {
    $siteUrl = 'https://github.com/julianbauer623-droid/venoratuning/releases/download/ios-latest/VenoraTuning-site-server.zip'
    $siteZipPath = Join-Path $env:TEMP 'VenoraTuning-site-server.zip'
    Write-Step "Installations-Website-Paket herunterladen: $siteUrl"
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $ProgressPreference = 'SilentlyContinue'
      Invoke-WebRequest -Uri $siteUrl -OutFile $siteZipPath -UseBasicParsing
    } catch {
      throw "Download des Website-Pakets fehlgeschlagen ($($_.Exception.Message)). Alternativ die ZIP manuell von der Release-Seite laden und mit -SiteZip <pfad> angeben."
    }
    Expand-Archive -LiteralPath $siteZipPath -DestinationPath $siteTarget -Force
  }
  foreach ($need in 'index.html', 'altstore.json', 'VenoraTuning.ipa', 'app.js', 'style.css') {
    if (-not (Test-Path (Join-Path $siteTarget $need))) {
      throw "Installations-Website unvollstaendig: $need fehlt in $siteTarget"
    }
  }
  Write-Step "Installations-Website kopiert: $siteTarget (https://$Domain/ios/)"

  $version = '1.0.0'
  $pkg = Join-Path $src 'package.json'
  if (Test-Path $pkg) {
    try {
      $v = (Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version
      if ("$v" -match '^\d+\.\d+\.\d+$') { $version = "$v" }
    } catch { }
  }
  $utf8NoBom = New-Object Text.UTF8Encoding($false)
  [IO.File]::WriteAllText((Join-Path $Target 'healthz.json'), ('{"ok":true,"app":"venoratuning","version":"' + $version + '"}'), $utf8NoBom)
  $count = (Get-ChildItem -LiteralPath $Target -Recurse -File).Count
  Write-Step "Dateien kopiert: $count (Version $version)"

  # --- 2. Apache-Konfiguration schreiben -----------------------------------
  $docRoot = ($Target -replace '\\', '/')
  $cfg = @"
# Von setup-windows.ps1 erzeugt: $Domain -> VenoraTuning (statische App in $docRoot)
# Nutzt mod_md (Let's Encrypt) mit den Grundeinstellungen aus unikate-https.conf.
<IfModule !watchdog_module>
  LoadModule watchdog_module modules/mod_watchdog.so
</IfModule>
<IfModule !md_module>
  LoadModule md_module modules/mod_md.so
</IfModule>
<IfModule !rewrite_module>
  LoadModule rewrite_module modules/mod_rewrite.so
</IfModule>
<IfModule !headers_module>
  LoadModule headers_module modules/mod_headers.so
</IfModule>
${mdGlobals}MDomain $Domain

<VirtualHost *:80>
  ServerName $Domain
  RewriteEngine On
  RewriteCond %{REQUEST_URI} !^/\.well-known/acme-challenge/
  RewriteRule ^ https://$Domain%{REQUEST_URI} [R=301,L,NE]
</VirtualHost>

<VirtualHost *:443>
  ServerName $Domain
  SSLEngine on
  SSLProtocol -all +TLSv1.2 +TLSv1.3
  DocumentRoot "$docRoot"

  RewriteEngine On
  RewriteRule ^/?healthz$ /healthz.json [PT,L]

  <Directory "$docRoot">
    Options -Indexes +FollowSymLinks
    AllowOverride None
    Require all granted
    AddType application/manifest+json .webmanifest
    Header set Cache-Control "no-cache"
  </Directory>

  <Directory "$docRoot/assets">
    Header set Cache-Control "public, max-age=86400"
  </Directory>

  <IfModule mod_headers.c>
    Header always set X-Content-Type-Options "nosniff"
    Header always set Referrer-Policy "no-referrer"
    Header always set X-Frame-Options "DENY"
    Header always set Cross-Origin-Opener-Policy "same-origin"
    Header always set Permissions-Policy "bluetooth=(self), camera=(), microphone=(), geolocation=()"
    Header always set Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    Header always unset X-Powered-By
  </IfModule>
</VirtualHost>
"@

  $backup = "${conf}.vor-venora-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item -LiteralPath $conf -Destination $backup -Force
  $oldExtra = $null
  if (Test-Path $extra) { $oldExtra = [IO.File]::ReadAllText($extra) }
  Write-Step "Sicherung httpd.conf: ${backup}"

  [IO.File]::WriteAllText($extra, $cfg, $utf8NoBom)
  $main = [IO.File]::ReadAllText($conf)
  if ($main -notmatch 'venora-https\.conf') {
    [IO.File]::WriteAllText($conf, $main.TrimEnd() + "`r`n`r`nInclude conf/extra/venora-https.conf`r`n")
  }

  function Restore-Conf {
    Copy-Item -LiteralPath $backup -Destination $conf -Force
    if ($null -ne $oldExtra) { [IO.File]::WriteAllText($extra, $oldExtra, $utf8NoBom) }
    elseif (Test-Path $extra) { Remove-Item -LiteralPath $extra -Force }
  }

  $checkOut = cmd /c "`"$httpd`" -t 2>&1"
  $checkCode = $LASTEXITCODE
  Write-Step "httpd -t: $(($checkOut -join ' | ').Trim())"
  if ($checkCode -ne 0) {
    Restore-Conf
    throw 'Apache lehnt die neue Konfiguration ab (wurde zurueckgesetzt).'
  }

  # --- 3. Apache-Dienst neu starten ----------------------------------------
  $svc = Get-Service -Name $Service -ErrorAction SilentlyContinue
  if (-not $svc) {
    Write-Step "Dienst $Service fehlt – wird eingerichtet ..."
    # Laeuft Apache gerade ohne Dienst (z. B. ueber XAMPP Control Panel)? Dann zuerst beenden.
    $manual = Get-Process -Name httpd -ErrorAction SilentlyContinue
    if ($manual) {
      Write-Step 'Apache laeuft ohne Dienst – beende laufende httpd-Prozesse ...'
      $manual | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep 2
    }
    cmd /c "`"$httpd`" -k install -n $Service" | Out-Null
    Start-Sleep 1
    $svc = Get-Service -Name $Service -ErrorAction SilentlyContinue
  }
  if (-not $svc) { throw "Apache-Dienst '$Service' konnte nicht gefunden/eingerichtet werden." }
  try { Set-Service -Name $Service -StartupType Automatic } catch { }
  Restart-Service -Name $Service -Force
  Start-Sleep 3
  $svc.Refresh()
  Write-Step "Dienst ${Service}: $($svc.Status)"
  if ($svc.Status -ne 'Running') { throw "Apache-Dienst laeuft nicht (Status: $($svc.Status))." }

  # --- 4. Auf Let's-Encrypt-Zertifikat warten --------------------------------
  $cert = Join-Path $Apache "md\domains\$Domain\pubcert.pem"
  if (Test-Path $cert) {
    Write-Step 'Zertifikat bereits vorhanden.'
  } else {
    Write-Step "Warte auf Let's-Encrypt-Zertifikat (bis ca. 2 Minuten) ..."
    for ($i = 0; $i -lt 60 -and -not (Test-Path $cert); $i++) {
      $job = Join-Path $Apache "md\staging\$Domain\job.json"
      if ((Test-Path $job) -and ([IO.File]::ReadAllText($job) -match '"finished":\s*true') -and -not (Test-Path $cert)) {
        Write-Step 'Zertifikat ausgestellt, Apache laedt es ...'
        Restart-Service -Name $Service -Force
        Start-Sleep 4
      } else {
        Start-Sleep 2
      }
    }
  }
  $hasCert = Test-Path $cert
  Write-Step "Zertifikat aktiv: $hasCert"
  if (-not $hasCert) {
    $errLog = Join-Path $Apache 'logs\error.log'
    if (Test-Path $errLog) {
      Get-Content -LiteralPath $errLog -Tail 12 | Where-Object { $_ -match 'md:|acme|error' } | ForEach-Object { Write-Step "  log: $_" }
    }
    throw "Kein Zertifikat fuer $Domain erhalten. DNS pruefen (venoratuning.duckdns.org -> Server-IP) und ob Port 80 von aussen erreichbar ist."
  }

  # --- 5. Health-Check (lokal ueber 127.0.0.1 mit echtem SNI + Zertifikat) ---
  $health = $null
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    for ($i = 0; $i -lt 5 -and -not $health; $i++) {
      try { $health = (& $curl.Source -sS -m 8 --resolve "${Domain}:443:127.0.0.1" "https://$Domain/healthz" 2>$null) -join '' } catch { }
      if (-not $health) { Start-Sleep 2 }
    }
  }
  if ($health) { Write-Step "Health-Check OK: $health" }
  else { Write-Step "Health-Check lokal nicht bestaetigt – bitte https://$Domain/healthz im Browser pruefen." }

  Write-Step ''
  Write-Step "FERTIG: https://$Domain"
  Write-Step 'In Bluefy auf dem iPhone oeffnen (nur https, nie http).'
  Exit-Setup 0
} catch {
  Write-Step "FEHLER: $($_.Exception.Message)"
  Exit-Setup 1
}
