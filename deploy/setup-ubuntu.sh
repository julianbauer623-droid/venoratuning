#!/usr/bin/env bash
# ============================================================================
# VenoraTuning – Server-Einrichtung (Ubuntu/Debian, als root/sudo ausführen)
#
#   Variante A (Standard, empfohlen):  Caddy holt automatisch Let's-Encrypt-TLS
#       sudo bash deploy/setup-ubuntu.sh
#   Variante B (Docker Compose):       App + Caddy als Container
#       sudo bash deploy/setup-ubuntu.sh --docker
#
# Optionale Umgebungsvariablen:
#   PORT=3000                interner HTTP-Port (nur Variante A)
#   DUCKDNS_TOKEN=xxxx       richtet DuckDNS-Auto-Update (alle 5 Min.) ein
#   DUCKDNS_SUB=venoratuning Subdomain (Default: venoratuning)
#   DOMAIN=venoratuning.duckdns.org  eigene Domain (Abweichung nur selten nötig)
#
# Voraussetzung: DNS (venoratuning.duckdns.org) zeigt auf diesen Server und
# Port 80/443 sind von außen erreichbar (Firewall UND ggf. Router/Provider).
# ============================================================================
set -euo pipefail

DOMAIN="${DOMAIN:-venoratuning.duckdns.org}"
DUCKDNS_SUB="${DUCKDNS_SUB:-venoratuning}"
APP_DIR="/opt/venoratuning"
SERVICE_NAME="venoratuning"
SERVICE_USER="venoratuning"
PORT="${PORT:-3000}"
MODE="native"

for arg in "$@"; do
  case "$arg" in
    --docker) MODE="docker" ;;
    --native) MODE="native" ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *)
      echo "Unbekannte Option: $arg (erlaubt: --docker, --native, --help)" >&2
      exit 1
      ;;
  esac
done

if [[ "${EUID}" -ne 0 ]]; then
  echo "Bitte mit Root-Rechten starten: sudo bash $0 $*" >&2
  exit 1
fi

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ ! -f "$SRC_DIR/index.html" || ! -f "$SRC_DIR/server.py" ]]; then
  echo "FEHLER: Projektdateien nicht gefunden in $SRC_DIR" >&2
  exit 1
fi

say() { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[Warnung]\033[0m %s\n' "$*"; }

install_pkg() {
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get install -y "$@"
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y "$@"
  elif command -v yum >/dev/null 2>&1; then
    yum install -y "$@"
  else
    warn "Kein bekannter Paketmanager gefunden – bitte manuell installieren: $*"
    return 1
  fi
}

copy_public_files() {
  # Kopiert ausschließlich die öffentlichen Frontend-Dateien + Server in APP_DIR
  mkdir -p "$APP_DIR/css" "$APP_DIR/js" "$APP_DIR/assets"
  cp -f "$SRC_DIR/index.html" "$SRC_DIR/offline.html" "$SRC_DIR/sw.js" "$SRC_DIR/manifest.webmanifest" "$SRC_DIR/server.py" "$APP_DIR/"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete "$SRC_DIR/css/" "$APP_DIR/css/"
    rsync -a --delete "$SRC_DIR/js/" "$APP_DIR/js/"
    rsync -a --delete "$SRC_DIR/assets/" "$APP_DIR/assets/"
  else
    rm -rf "$APP_DIR/css" "$APP_DIR/js" "$APP_DIR/assets"
    cp -r "$SRC_DIR/css" "$SRC_DIR/js" "$SRC_DIR/assets" "$APP_DIR/"
  fi
}

open_firewall() {
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    say "UFW-Firewall: Ports 80/tcp, 443/tcp und 443/udp werden geöffnet"
    ufw allow 80/tcp >/dev/null || true
    ufw allow 443/tcp >/dev/null || true
    ufw allow 443/udp >/dev/null || true
  else
    warn "UFW ist nicht aktiv – stelle sicher, dass Ports 80/443 in der Firewall/Host-Router-Konfiguration offen sind."
  fi
}

setup_duckdns_cron() {
  if [[ -z "${DUCKDNS_TOKEN:-}" ]]; then
    echo "  (Kein DUCKDNS_TOKEN gesetzt – DuckDNS-IP muss selbst aktuell gehalten werden.)"
    return
  fi
  say "DuckDNS-Auto-Update wird eingerichtet (Subdomain: ${DUCKDNS_SUB})"
  local cronfile="/etc/cron.d/venoratuning-duckdns"
  cat > "$cronfile" <<EOF
# Aktualisiert die DuckDNS-IP alle 5 Minuten (venoratuning)
*/5 * * * * root curl -fsS "https://www.duckdns.org/update?domains=${DUCKDNS_SUB}&token=${DUCKDNS_TOKEN}&ip=" -o /var/log/venoratuning-duckdns.log 2>&1
EOF
  chmod 600 "$cronfile"
  # sofort einmal ausführen
  curl -fsS "https://www.duckdns.org/update?domains=${DUCKDNS_SUB}&token=${DUCKDNS_TOKEN}&ip=" || warn "DuckDNS-Update fehlgeschlagen – Token/Netz prüfen."
  echo
}

# ============================================================================
# Variante B: Docker Compose
# ============================================================================
if [[ "$MODE" == "docker" ]]; then
  say "Modus: Docker Compose"
  if ! command -v docker >/dev/null 2>&1; then
    echo "Docker ist nicht installiert. Bitte zuerst Docker installieren (https://docs.docker.com/engine/install/) oder ohne --docker ausführen." >&2
    exit 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    echo "Das Docker-Compose-Plugin (docker compose) fehlt. Bitte installieren (Paket docker-compose-plugin) oder ohne --docker ausführen." >&2
    exit 1
  fi

  say "Dateien werden nach $APP_DIR kopiert"
  mkdir -p "$APP_DIR/deploy"
  copy_public_files
  cp -f "$SRC_DIR/docker-compose.yml" "$APP_DIR/"
  cp -f "$SRC_DIR/deploy/Dockerfile" "$SRC_DIR/deploy/Caddyfile.docker" "$APP_DIR/deploy/"
  if [[ "$DOMAIN" != "venoratuning.duckdns.org" ]]; then
    sed -i "s/venoratuning\.duckdns\.org/${DOMAIN}/g" "$APP_DIR/deploy/Caddyfile.docker"
  fi
  touch "$APP_DIR/.docker-mode"

  say "Container werden gebaut und gestartet (app + caddy)"
  (cd "$APP_DIR" && docker compose up -d --build)

  open_firewall
  setup_duckdns_cron

  say "Fertig! Öffne in Bluefy: https://${DOMAIN}"
  echo "  Status:   cd $APP_DIR && docker compose ps"
  echo "  Logs:     cd $APP_DIR && docker compose logs -f --tail=80"
  exit 0
fi

# ============================================================================
# Variante A: Nativ (systemd + Python-Server + Caddy)
# ============================================================================
say "Modus: Nativ (systemd + Caddy mit automatischem HTTPS)"

if ! command -v python3 >/dev/null 2>&1; then
  say "Python 3 wird installiert"
  apt-get update -y || true
  install_pkg python3
fi
if ! command -v curl >/dev/null 2>&1 || ! command -v rsync >/dev/null 2>&1; then
  apt-get update -y || true
  install_pkg curl ca-certificates rsync || true
fi
PYTHON_BIN="$(command -v python3)"
echo "  Python: $($PYTHON_BIN --version 2>&1) ($PYTHON_BIN)"

if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi

say "Dateien werden nach $APP_DIR installiert"
mkdir -p "$APP_DIR"
copy_public_files
rm -f "$APP_DIR/.docker-mode"
chown -R "root:${SERVICE_USER}" "$APP_DIR"
chmod -R u=rwX,g=rX,o= "$APP_DIR"

say "systemd-Dienst ${SERVICE_NAME}.service wird eingerichtet"
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=VenoraTuning – statischer Server (E3 / E3 Pro BLE Studio)
Documentation=https://${DOMAIN}/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${APP_DIR}
Environment=PYTHONDONTWRITEBYTECODE=1
Environment=PYTHONUNBUFFERED=1
Environment=HOST=127.0.0.1
Environment=PORT=${PORT}
ExecStart=${PYTHON_BIN} ${APP_DIR}/server.py
Restart=always
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}.service" >/dev/null
systemctl restart "${SERVICE_NAME}.service"

say "Warte auf lokalen Health-Check (http://127.0.0.1:${PORT}/healthz) …"
ok=0
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 0.5
done
if [[ "$ok" != "1" ]]; then
  echo "FEHLER: Der Dienst antwortet nicht. Logs:" >&2
  journalctl -u "${SERVICE_NAME}.service" -n 50 --no-pager >&2 || true
  exit 1
fi
echo "  Health-Check OK."

# ---- Caddy installieren ----
if ! command -v caddy >/dev/null 2>&1; then
  say "Caddy wird installiert"
  if ! (apt-get update -y && install_pkg caddy); then
    warn "Caddy nicht in den Standard-Repos – füge offizielles Caddy-Repo hinzu (Cloudsmith)"
    install_pkg debian-keyring debian-archive-keyring apt-transport-https curl gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    install_pkg caddy
  fi
fi
echo "  Caddy: $(caddy version 2>/dev/null || echo unbekannt)"

say "Caddyfile für ${DOMAIN} wird geschrieben"
if [[ -f /etc/caddy/Caddyfile ]] && ! grep -q "VenoraTuning" /etc/caddy/Caddyfile 2>/dev/null; then
  cp -f /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$(date +%Y%m%d-%H%M%S)"
  echo "  Bestehende Caddyfile wurde gesichert."
fi
mkdir -p /etc/caddy
sed -e "s/venoratuning\.duckdns\.org/${DOMAIN}/g" -e "s/127\.0\.0\.1:3000/127.0.0.1:${PORT}/g" "$SRC_DIR/Caddyfile" > /etc/caddy/Caddyfile

systemctl enable caddy >/dev/null 2>&1 || true
systemctl reload caddy >/dev/null 2>&1 || systemctl restart caddy

open_firewall
setup_duckdns_cron

cat <<EOF

============================================================================
 VenoraTuning ist eingerichtet!
============================================================================
 App-URL (Bluefy):   https://${DOMAIN}
 Health-Check:       curl http://127.0.0.1:${PORT}/healthz

 Bitte jetzt in Bluefy auf dem iPhone öffnen (NICHT http:// verwenden –
 Web Bluetooth benötigt zwingend HTTPS). Der erste Aufruf kann einige
 Sekunden dauern, während Caddy das Let's-Encrypt-Zertifikat holt.

 Nützliche Befehle:
   systemctl status ${SERVICE_NAME} caddy
   journalctl -u ${SERVICE_NAME} -f
   journalctl -u caddy -f
   bash deploy/update.sh          (nach Code-Änderungen erneut ausführen)

 Wenn HTTPS nicht klappt:
   - Zeigt ${DOMAIN} auf diese Server-IP?   (nslookup ${DOMAIN} 8.8.8.8)
   - Sind Port 80 und 443 wirklich offen?   (ufw status; ggf. Router/Provider)
   - Caddy-Log prüfen:                       journalctl -u caddy -n 100 --no-pager
============================================================================
EOF
