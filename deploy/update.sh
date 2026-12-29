#!/usr/bin/env bash
# ============================================================================
# VenoraTuning – Update auf einem bereits eingerichteten Server (als root/sudo)
#   sudo bash deploy/update.sh
# Erkennt automatisch, ob nativ (systemd + Caddy) oder Docker Compose läuft.
# ============================================================================
set -euo pipefail

APP_DIR="/opt/venoratuning"
SERVICE_NAME="venoratuning"
SERVICE_USER="venoratuning"
PORT="${PORT:-3000}"
DOMAIN="${DOMAIN:-venoratuning.duckdns.org}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Bitte mit Root-Rechten starten: sudo bash $0" >&2
  exit 1
fi

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ ! -f "$SRC_DIR/index.html" ]]; then
  echo "FEHLER: Projektdateien nicht gefunden in $SRC_DIR" >&2
  exit 1
fi

say() { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }

copy_public_files() {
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

if [[ -f "$APP_DIR/.docker-mode" ]]; then
  say "Docker-Compose-Update"
  if ! command -v docker >/dev/null 2>&1; then
    echo "FEHLER: Docker nicht gefunden." >&2
    exit 1
  fi
  mkdir -p "$APP_DIR/deploy"
  copy_public_files
  cp -f "$SRC_DIR/docker-compose.yml" "$APP_DIR/"
  cp -f "$SRC_DIR/deploy/Dockerfile" "$SRC_DIR/deploy/Caddyfile.docker" "$APP_DIR/deploy/"
  (cd "$APP_DIR" && docker compose up -d --build)
  echo "Fertig. https://${DOMAIN} in Bluefy neu laden."
  exit 0
fi

say "Natives Update"
if [[ ! -d "/etc/systemd/system" ]]; then
  echo "FEHLER: systemd nicht gefunden – bitte zuerst deploy/setup-ubuntu.sh ausführen." >&2
  exit 1
fi
copy_public_files
if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  chown -R "root:${SERVICE_USER}" "$APP_DIR"
  chmod -R u=rwX,g=rX,o= "$APP_DIR"
fi
systemctl restart "${SERVICE_NAME}.service"

ok=0
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 0.5
done
if [[ "$ok" == "1" ]]; then
  echo "Health-Check OK."
else
  echo "WARNUNG: Health-Check fehlgeschlagen. Logs:" >&2
  journalctl -u "${SERVICE_NAME}.service" -n 40 --no-pager >&2 || true
  exit 1
fi

echo "Fertig. Öffne https://${DOMAIN} in Bluefy und lade die Seite neu."
