<#
.SYNOPSIS
  VenoraTuning – Deploy/Update vom Windows-PC auf den Server (PowerShell 5.1+).

.DESCRIPTION
  Packt die benötigten Projektdateien mit Windows-tar (bsdtar) in ein tar.gz,
  lädt es per scp nach /tmp und entpackt es auf dem Server nach /opt/venoratuning-src.
  Danach wird je nach Modus:
    deploy  -> deploy/setup-ubuntu.sh ausgeführt (Ersteinrichtung, idempotent)
    update  -> deploy/update.sh ausgeführt (nur Dateien aktualisieren, Dienst neu starten)
    upload  -> nur hochladen & entpacken (nichts ausführen)

  Voraussetzungen auf dem Windows-PC: OpenSSH-Client (ssh/scp) und tar.exe
  (in Windows 10 1803+ / Windows 11 enthalten). SSH-Key oder Passwort-Login für root.

.EXAMPLE
  .\deploy\deploy.ps1
  .\deploy\deploy.ps1 -Mode update
  .\deploy\deploy.ps1 -Docker
  .\deploy\deploy.ps1 -DuckDnsToken "dein-duckdns-token"
#>
[CmdletBinding()]
param(
  [string]$Server = "91.212.121.105",
  [string]$User = "root",
  [int]$Port = 22,
  [ValidateSet("deploy", "update", "upload")]
  [string]$Mode = "deploy",
  [switch]$Docker,
  [string]$DuckDnsToken = ""
)

$ErrorActionPreference = "Stop"

function Fail([string]$msg) {
  Write-Host "FEHLER: $msg" -ForegroundColor Red
  exit 1
}

foreach ($cmd in @("tar", "scp", "ssh")) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Fail "'$cmd' wurde nicht gefunden. OpenSSH-Client und tar.exe (Windows 10 1803+) müssen installiert sein."
  }
}
if ($DuckDnsToken -and ($DuckDnsToken -notmatch '^[A-Za-z0-9\-]+$')) {
  Fail "DUCKDNS_TOKEN enthält unerwartete Zeichen (nur Buchstaben, Ziffern, Bindestrich)."
}

$Root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $Root "index.html"))) {
  Fail "Projektdateien nicht gefunden in $Root"
}

# Nur diese Dateien/Ordner gehen auf den Server (Tests, Screenshots, tools bleiben lokal).
$items = @(
  "index.html", "offline.html", "sw.js", "manifest.webmanifest", "server.py",
  "Caddyfile", "docker-compose.yml", "deploy", "css", "js", "assets"
)
foreach ($it in $items) {
  if (-not (Test-Path (Join-Path $Root $it))) { Fail "Fehlt im Projektordner: $it" }
}

$tarFile = Join-Path ([System.IO.Path]::GetTempPath()) ("venoratuning-src-{0}.tar.gz" -f (Get-Date -Format "yyyyMMdd-HHmmss"))
try {
  Write-Host "==> Packe Projektdateien ..." -ForegroundColor Cyan
  & tar -czf $tarFile -C $Root @items
  if ($LASTEXITCODE -ne 0) { Fail "tar ist fehlgeschlagen (Exitcode $LASTEXITCODE)." }
  $size = [Math]::Round((Get-Item $tarFile).Length / 1KB, 1)
  Write-Host "    $tarFile ($size KB)"

  $target = "{0}@{1}" -f $User, $Server
  $remoteTar = "/tmp/venoratuning-src.tar.gz"

  Write-Host "==> Lade zu $target hoch (Port $Port) ..." -ForegroundColor Cyan
  & scp -P $Port $tarFile ("{0}:{1}" -f $target, $remoteTar)
  if ($LASTEXITCODE -ne 0) { Fail "scp fehlgeschlagen (Exitcode $LASTEXITCODE). SSH-Zugang zu $target prüfen." }

  switch ($Mode) {
    "deploy" {
      $run = "bash deploy/setup-ubuntu.sh"
      if ($Docker) { $run += " --docker" }
      if ($DuckDnsToken) { $run = "DUCKDNS_TOKEN='$DuckDnsToken' " + $run }
    }
    "update" { $run = "bash deploy/update.sh" }
    default { $run = "echo 'Upload abgeschlossen (Modus upload).'" }
  }

  $remoteCmd = "mkdir -p /opt/venoratuning-src && tar -xzf $remoteTar -C /opt/venoratuning-src && rm -f $remoteTar && cd /opt/venoratuning-src && $run"

  Write-Host "==> Führe auf dem Server aus: $Mode" -ForegroundColor Cyan
  & ssh -p $Port -t $target $remoteCmd
  if ($LASTEXITCODE -ne 0) { Fail "Remote-Befehl fehlgeschlagen (Exitcode $LASTEXITCODE)." }

  if ($Mode -ne "upload") {
    Write-Host ""
    Write-Host "Fertig. In Bluefy oeffnen: https://venoratuning.duckdns.org" -ForegroundColor Green
    Write-Host "Health-Check: https://venoratuning.duckdns.org/healthz" -ForegroundColor Green
  }
}
finally {
  if (Test-Path $tarFile) { Remove-Item -Force $tarFile -ErrorAction SilentlyContinue }
}
