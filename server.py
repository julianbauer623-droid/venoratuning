#!/usr/bin/env python3
"""
VenoraTuning – abhängigkeitsfreier statischer Server (Python 3.8+).

Liefert ausschließlich die öffentlichen Frontend-Dateien aus (index.html, css/, js/, assets/,
sw.js, manifest.webmanifest, offline.html) und einen /healthz-Endpunkt.
Alles andere (Tests, Deploy-Skripte, README, .git, server.py selbst) ist nicht erreichbar.

Start:   python server.py        (bzw. PORT=8080 python server.py)
"""

from __future__ import annotations

import json
import os
import posixpath
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

ROOT = os.path.realpath(os.path.dirname(os.path.abspath(__file__)))
VERSION = "1.0.0"

ALLOWED_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/offline.html": "offline.html",
    "/sw.js": "sw.js",
    "/manifest.webmanifest": "manifest.webmanifest",
    "/favicon.ico": "assets/favicon-32.png",
}
ALLOWED_PREFIXES = ("/css/", "/js/", "/assets/")
ALLOWED_ASSET_EXT = {".css", ".js", ".png", ".svg", ".ico", ".webmanifest", ".txt", ".woff2"}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".woff2": "font/woff2",
}

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "bluetooth=(self), camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": (
        "default-src 'self'; "
        "script-src 'self'; "
        "style-src 'self'; "
        "img-src 'self' data: blob:; "
        "connect-src 'self'; "
        "manifest-src 'self'; "
        "worker-src 'self'; "
        "base-uri 'self'; "
        "form-action 'self'; "
        "frame-ancestors 'none'"
    ),
}


def resolve_public_path(url_path: str):
    """Bildet einen URL-Pfad auf eine erlaubte Datei unterhalb von ROOT ab. None = 404."""
    if "\x00" in url_path or "\\" in url_path:
        return None
    decoded = unquote(url_path)
    if "\x00" in decoded or "\\" in decoded:
        return None
    # Normalisieren; ".."-Segmente dürfen nicht in den Pfad gelangen
    norm = posixpath.normpath("/" + decoded.lstrip("/"))
    if decoded.endswith("/") and norm != "/":
        norm += "/"

    if norm in ALLOWED_FILES:
        rel = ALLOWED_FILES[norm]
    elif norm.startswith(ALLOWED_PREFIXES) and not norm.endswith("/"):
        if not any(norm.startswith(p) for p in ALLOWED_PREFIXES):
            return None
        ext = os.path.splitext(norm)[1].lower()
        if ext not in ALLOWED_ASSET_EXT:
            return None
        rel = norm.lstrip("/")
    else:
        return None

    full = os.path.realpath(os.path.join(ROOT, *rel.split("/")))
    if not (full == ROOT or full.startswith(ROOT + os.sep)):
        return None
    if not os.path.isfile(full):
        return None
    return full, rel


class VenoraHandler(BaseHTTPRequestHandler):
    server_version = "VenoraTuning"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003
        try:
            sys.stderr.write("[%s] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), fmt % args))
        except Exception:
            pass

    def _send(self, status: int, body: bytes, content_type: str, cache: str, head_only: bool = False, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        for k, v in SECURITY_HEADERS.items():
            self.send_header(k, v)
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _not_found(self, head_only=False):
        body = (
            "<!DOCTYPE html><html lang=\"de\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" "
            "content=\"width=device-width, initial-scale=1\"><title>404 – VenoraTuning</title></head>"
            "<body><h1>404 – Nicht gefunden</h1><p><a href=\"/\">Zur Startseite</a></p>"
            "</body></html>"
        ).encode("utf-8")
        self._send(404, body, "text/html; charset=utf-8", "no-store", head_only)

    def _handle(self, head_only: bool):
        try:
            path = urlsplit(self.path).path or "/"
        except Exception:
            self._not_found(head_only)
            return

        if path == "/healthz":
            body = json.dumps({"ok": True, "app": "venoratuning", "version": VERSION}).encode("utf-8")
            self._send(200, body, "application/json; charset=utf-8", "no-store", head_only)
            return

        resolved = resolve_public_path(path)
        if not resolved:
            self._not_found(head_only)
            return
        full, rel = resolved
        try:
            with open(full, "rb") as fh:
                body = fh.read()
        except OSError:
            self._not_found(head_only)
            return

        ext = os.path.splitext(full)[1].lower()
        ctype = MIME.get(ext, "application/octet-stream")
        cache = "public, max-age=86400" if norm_startswith_assets(rel) else "no-cache"
        self._send(200, body, ctype, cache, head_only)

    def do_GET(self):  # noqa: N802
        self._handle(False)

    def do_HEAD(self):  # noqa: N802
        self._handle(True)

    def do_POST(self):  # noqa: N802
        self._not_found(False)

    def do_OPTIONS(self):  # noqa: N802
        self._send(405, b"", "text/plain; charset=utf-8", "no-store", False, extra={"Allow": "GET, HEAD"})


def norm_startswith_assets(rel: str) -> bool:
    return rel.replace("\\", "/").startswith("assets/")


class VenoraServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> int:
    host = os.environ.get("HOST", "0.0.0.0")
    try:
        port = int(os.environ.get("PORT", "3000"))
    except ValueError:
        sys.stderr.write("Ungültiger PORT – Standard 3000 wird verwendet.\n")
        port = 3000

    if not os.path.isfile(os.path.join(ROOT, "index.html")):
        sys.stderr.write(f"FEHLER: index.html nicht gefunden in {ROOT}\n")
        return 1

    httpd = VenoraServer((host, port), VenoraHandler)
    sys.stderr.write(f"VenoraTuning {VERSION} läuft auf http://{host}:{port} (Wurzel: {ROOT})\n")
    sys.stderr.flush()
    try:
        httpd.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
