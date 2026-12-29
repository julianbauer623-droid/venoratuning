#!/usr/bin/env python3
"""Baut die Web-App als klassisches Skript-Bundle für die native iOS-App (WKWebView, file://).

Warum? WKWebView führt bei `loadFileURL(...)` keine ES-Module (`<script type="module">`) aus –
die App bliebe leer. Deshalb werden die Module in Abhängigkeitsreihenfolge zu einer einzigen
klassischen Datei `js/app.bundle.js` zusammengezogen und `index.html` verweist darauf.

Verwendung:
    python ios/bundle_web.py                 # Ziel: ios/web (für den GitHub-Actions-Build)
    python ios/bundle_web.py --out <ordner>  # anderes Zielverzeichnis

Das Ergebnis enthält nur die Laufzeit-Dateien (index.html, css/, js/app.bundle.js, assets/,
offline.html, manifest.webmanifest) – keine Tests, kein sw.js, keine Module.
"""
import argparse
import io
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# Reihenfolge = Abhängigkeitsreihenfolge (jede Datei nutzt nur Namen aus den vorherigen + eigene)
BUNDLE_ORDER = ["js/crypto.js", "js/protocol.js", "js/ninebot.js", "js/tuning.js", "js/app.js"]

IMPORT_FROM = re.compile(r"^import\s[^;]*?from\s+['\"][^'\"]+['\"];?[ \t]*\r?\n", re.M)
IMPORT_BARE = re.compile(r"^import\s+['\"][^'\"]+['\"];?[ \t]*\r?\n", re.M)
EXPORT_LIST = re.compile(r"^export\s+\{[^}]*\}\s*(?:from\s+['\"][^'\"]+['\"])?;?[ \t]*\r?\n", re.M)
EXPORT_DECL = re.compile(r"^export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)", re.M)
LEFTOVER = re.compile(r"^[ \t]*(import|export)\b", re.M)
TOP_DECL = re.compile(r"^(?:export\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)")


def top_level_names(src: str) -> list:
    names = []
    for line in src.splitlines():
        m = TOP_DECL.match(line)
        if m:
            names.append(m.group(1))
    return names


def rename_ident(src: str, name: str, new_name: str) -> str:
    # Nur freie Bezeichner umbenennen (nicht nach '.' als Eigenschaft, nicht als Teil eines längeren Namens).
    return re.sub(r"(?<![\w$.])" + re.escape(name) + r"(?![\w$])", new_name, src)


def build(out_dir: str) -> None:
    os.makedirs(out_dir, exist_ok=True)
    # 1. Statische Laufzeit-Dateien kopieren (manifest.webmanifest wird in der nativen App nicht gebraucht)
    for fname in ("index.html", "offline.html"):
        shutil.copyfile(os.path.join(ROOT, fname), os.path.join(out_dir, fname))
    for d in ("css", "assets"):
        dst = os.path.join(out_dir, d)
        if os.path.isdir(dst):
            shutil.rmtree(dst)
        shutil.copytree(os.path.join(ROOT, d), dst)
    js_out = os.path.join(out_dir, "js")
    if os.path.isdir(js_out):
        shutil.rmtree(js_out)
    os.makedirs(js_out)

    # 2. Module zu einem klassischen Skript zusammenziehen.
    #    Alle Dateien landen in einer gemeinsamen IIFE (strict mode, wie ES-Module).
    #    Kollidieren Top-Level-Namen zwischen Dateien (z. B. sleep, hex2), werden die
    #    Namen in den späteren Dateien eindeutig umbenannt.
    parts = []
    seen = set()
    renamed_report = []
    for idx, rel in enumerate(BUNDLE_ORDER):
        src = io.open(os.path.join(ROOT, rel), encoding="utf-8").read()
        if '"""#' in src:
            raise SystemExit(f"{rel}: enthält die Sequenz '\"\"\"#' – mit bridge.js kollidierbar.")
        out = IMPORT_FROM.sub("", src)
        out = IMPORT_BARE.sub("", out)
        out = EXPORT_LIST.sub("", out)
        out = EXPORT_DECL.sub("", out)
        m = LEFTOVER.search(out)
        if m:
            line = out[m.start():].splitlines()[0]
            raise SystemExit(f"{rel}: nicht unterstützte import/export-Anweisung: {line[:90]!r}")
        declared = top_level_names(out)
        # Doppelte Deklarationen innerhalb derselben Datei sind ein Fehler (nicht umbenennen).
        own = [n for n in declared if n in set(declared[:declared.index(n)])]
        if own:
            raise SystemExit(f"{rel}: doppelte Top-Level-Namen innerhalb der Datei: {sorted(set(own))}")
        for name in declared:
            if name in seen:
                new_name = f"__v{idx}_{name}"
                out = rename_ident(out, name, new_name)
                renamed_report.append(f"{name} -> {new_name} ({rel})")
        declared_after = top_level_names(out)
        clash = [n for n in declared_after if n in seen]
        if clash:
            raise SystemExit(f"{rel}: Umbenennung fehlgeschlagen für {clash}")
        seen.update(declared_after)
        parts.append(f"\n// ======================================================================\n// {rel}\n// ======================================================================\n")
        parts.append(out)

    bundle = (
        "/* VenoraTuning – klassisches Bundle für die native iOS-App (WKWebView, file://).\n"
        " * Automatisch erzeugt von ios/bundle_web.py – nicht bearbeiten. Quelldateien: js/*.js\n"
        " */\n"
        "(function () {\n'use strict';\n"
        + "".join(parts)
        + "\n})();\n"
    )
    io.open(os.path.join(js_out, "app.bundle.js"), "w", encoding="utf-8", newline="\n").write(bundle)
    if renamed_report:
        print("  Kollisions-Umbenennungen:", "; ".join(renamed_report))

    # 3. index.html auf das klassische Bundle umstellen (kein type="module" unter file://)
    html_path = os.path.join(out_dir, "index.html")
    html = io.open(html_path, encoding="utf-8").read()
    tag = '<script type="module" src="js/app.js"></script>'
    if tag not in html:
        raise SystemExit("index.html: Script-Tag '<script type=\"module\" src=\"js/app.js\"></script>' nicht gefunden.")
    html = html.replace(tag, '<script src="js/app.bundle.js"></script>')
    # Kein Web-App-Manifest in der nativen App: unter file:// (Origin "null") wird der Abruf von
    # WebKit/Chromium als CORS-Fehler protokolliert und die App wird ohnehin nicht als PWA installiert.
    html = re.sub(r'^[ \t]*<link\s+rel="manifest"[^>]*>\r?\n', "", html, flags=re.M)
    io.open(html_path, "w", encoding="utf-8", newline="\n").write(html)

    print(f"iOS-Web-Bundle geschrieben nach {out_dir}")
    print(f"  js/app.bundle.js: {len(bundle)} Zeichen")
    print(f"  Dateien: {sorted(os.listdir(out_dir))}")


def main() -> int:
    ap = argparse.ArgumentParser(description="Web-App für die native iOS-App bündeln (klassisches Skript).")
    ap.add_argument("--out", default=os.path.join(HERE, "web"), help="Zielverzeichnis (Standard: ios/web)")
    args = ap.parse_args()
    build(os.path.abspath(args.out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
