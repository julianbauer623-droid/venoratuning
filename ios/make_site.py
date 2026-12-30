#!/usr/bin/env python3
"""Baut die Installations-Website für GitHub Pages.

Kopiert docs/ (index.html, style.css, app.js, Icons …) in den Ausgabeordner,
legt die aktuelle VenoraTuning.ipa dazu und erzeugt altstore.json für
AltStore Classic (Quell-URL) sowie SideStore. Version, Build, Mindest-iOS,
Größe und Datum kommen aus Info.plist bzw. der IPA-Datei.

Aufruf:
    python3 ios/make_site.py --ipa ios/build/VenoraTuning.ipa --docs docs --out site
"""
from __future__ import annotations

import argparse
import datetime as dt
import io
import json
import os
import plistlib
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DOCS = os.path.join(HERE, "..", "docs")
DEFAULT_BASE_URL = "https://julianbauer623-droid.github.io/venoratuning"
DEFAULT_PLIST = os.path.join(HERE, "VenoraTuning", "Info.plist")
APP_NAME = "VenoraTuning"
BUNDLE_ID = "org.venoratuning.app"
TINT = "#2FE6FF"


def fail(message: str) -> None:
    sys.stderr.write("FEHLER: " + message + "\n")
    raise SystemExit(1)


def build_source(plist: dict, ipa_size: int, base_url: str, date: dt.datetime) -> dict:
    version = str(plist.get("CFBundleShortVersionString") or "")
    build = str(plist.get("CFBundleVersion") or "")
    min_os = str(plist.get("MinimumOSVersion") or "15.0")
    if not version or not build:
        fail("Info.plist enthält keine Version/Build-Nummer.")

    privacy = {
        key: value
        for key, value in plist.items()
        if key.endswith("UsageDescription") and isinstance(value, str) and value.strip()
    }
    if "NSBluetoothAlwaysUsageDescription" not in privacy:
        fail("Info.plist: NSBluetoothAlwaysUsageDescription fehlt.")

    icon_url = base_url + "/icon-512.png"
    ipa_url = base_url + "/VenoraTuning.ipa"
    localized = (
        "VenoraTuning verbindet sich direkt per CoreBluetooth mit deinem Segway-Ninebot E3 / E3 Pro: "
        "entsperren, Sport 32 km/h, Seriennummern- und Regionstest mit ehrlicher Readback-Anzeige, Diagnose "
        "und Log. Die komplette Oberfläche läuft offline aus dem App-Bundle – kein Server, kein Bluefy, kein Konto."
    )
    return {
        "name": APP_NAME,
        "subtitle": "Roller-Tuning für Segway-Ninebot E3 / E3 Pro – offline per Bluetooth",
        "description": (
            "Offizielle Quelle für VenoraTuning (iOS). Native App mit CoreBluetooth für Segway-Ninebot E3 / E3 Pro. "
            "Die IPA ist unsigniert und wird von AltStore, SideStore oder Sideloadly mit deiner Apple-ID signiert."
        ),
        "iconURL": icon_url,
        "headerURL": base_url + "/header.png",
        "website": base_url + "/",
        "tintColor": TINT,
        "featuredApps": [BUNDLE_ID],
        "apps": [
            {
                "name": APP_NAME,
                "bundleIdentifier": BUNDLE_ID,
                "developerName": "VenoraTuning",
                "subtitle": "E3 / E3 Pro: entsperren, Sport 32 km/h, Seriennummer & Diagnose – offline per Bluetooth.",
                "localizedDescription": localized,
                "iconURL": icon_url,
                "tintColor": TINT,
                "category": "utilities",
                "screenshots": [],
                "versions": [
                    {
                        "version": version,
                        "buildVersion": build,
                        "date": date.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
                        "localizedDescription": (
                            f"Version {version} (Build {build}): native iOS-App mit CoreBluetooth-Brücke, "
                            "Offline-Bundle und AltStore-Quelle."
                        ),
                        "downloadURL": ipa_url,
                        "size": ipa_size,
                        "minOSVersion": min_os,
                    }
                ],
                "appPermissions": {
                    "entitlements": [],
                    "privacy": privacy,
                },
            }
        ],
        "news": [],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Erzeugt die GitHub-Pages-Seite mit IPA und altstore.json.")
    parser.add_argument("--ipa", required=True, help="Pfad zur gebauten VenoraTuning.ipa")
    parser.add_argument("--docs", default=DEFAULT_DOCS, help="Quellordner der Website (docs/)")
    parser.add_argument("--out", required=True, help="Ausgabeordner für das Pages-Artefakt")
    parser.add_argument("--base-url", default=os.environ.get("VENORA_SITE_URL", DEFAULT_BASE_URL),
                        help="Öffentliche Basis-URL der Website (HTTPS, ohne Slash am Ende)")
    parser.add_argument("--plist", default=DEFAULT_PLIST, help="Pfad zur Info.plist")
    parser.add_argument("--date", default="", help="Release-Datum (ISO 8601, Standard: jetzt UTC)")
    args = parser.parse_args()

    base_url = args.base_url.rstrip("/")
    if not base_url.startswith("https://"):
        fail("--base-url muss mit https:// beginnen (AltStore verlangt HTTPS).")

    if not os.path.isfile(args.ipa):
        fail(f"IPA nicht gefunden: {args.ipa}")
    ipa_size = os.path.getsize(args.ipa)
    if ipa_size < 100_000:
        fail(f"IPA ist unerwartet klein ({ipa_size} Bytes).")

    if not os.path.isfile(args.plist):
        fail(f"Info.plist nicht gefunden: {args.plist}")
    with open(args.plist, "rb") as f:
        plist = plistlib.load(f)

    docs = os.path.realpath(args.docs)
    out = os.path.realpath(args.out)
    if not os.path.isfile(os.path.join(docs, "index.html")):
        fail(f"docs/index.html fehlt in {docs}")
    if out == docs or out.startswith(docs + os.sep):
        fail("--out darf nicht im docs-Ordner liegen.")
    if os.path.isdir(out):
        shutil.rmtree(out)
    shutil.copytree(docs, out)

    if args.date:
        try:
            date = dt.datetime.fromisoformat(args.date.replace("Z", "+00:00"))
        except ValueError:
            fail(f"Ungültiges --date: {args.date}")
        if date.tzinfo is None:
            date = date.replace(tzinfo=dt.timezone.utc)
        date = date.astimezone(dt.timezone.utc)
    else:
        date = dt.datetime.now(dt.timezone.utc)

    shutil.copyfile(args.ipa, os.path.join(out, "VenoraTuning.ipa"))
    source = build_source(plist, ipa_size, base_url, date)
    json_path = os.path.join(out, "altstore.json")
    with io.open(json_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(source, f, ensure_ascii=False, indent=2)
        f.write("\n")

    # Platzhalter in docs/index.html durch die tatsächliche Basis-URL ersetzen
    # (GitHub Pages oder z. B. https://venoratuning.duckdns.org/ios auf dem eigenen Server).
    from urllib.parse import quote
    source_url = base_url + "/altstore.json"
    ipa_url = base_url + "/VenoraTuning.ipa"
    index_path = os.path.join(out, "index.html")
    with io.open(index_path, encoding="utf-8") as f:
        html = f.read()
    replacements = {
        "__SOURCE_URL_ENC__": quote(source_url, safe=""),
        "__IPA_URL_ENC__": quote(ipa_url, safe=""),
        "__SOURCE_URL__": source_url,
    }
    for token, value in replacements.items():
        html = html.replace(token, value)
    leftover = sorted(set(token for token in replacements if token in html))
    if leftover:
        fail("Nicht ersetzte Platzhalter in index.html: " + ", ".join(leftover))
    with io.open(index_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(html)

    # Website gegen die erzeugte Quelle prüfen: Deep-Links und sichtbare URL müssen passen.
    checks = [
        source_url,
        quote(source_url, safe=""),
        quote(ipa_url, safe=""),
        "altstore-classic://source?url=" + quote(source_url, safe=""),
        "altstore-classic://install?url=" + quote(ipa_url, safe=""),
        "sidestore://source?url=" + quote(source_url, safe=""),
    ]
    for needle in checks:
        if needle not in html:
            fail("docs/index.html enthält nicht den erwarteten Link: " + needle)
    if "VenoraTuning.ipa" not in html:
        fail("docs/index.html verlinkt die IPA nicht.")

    # Pflichtdateien im Pages-Artefakt
    for rel in ["index.html", "style.css", "app.js", "altstore.json", "VenoraTuning.ipa",
                "icon-192.png", "icon-512.png", "header.png", "apple-touch-icon.png"]:
        if not os.path.isfile(os.path.join(out, rel)):
            fail("Pflichtdatei fehlt im Pages-Ordner: " + rel)

    print(f"Website gebaut: {out}")
    print(f"  Quelle:  {source_url}")
    print(f"  IPA:     {ipa_url} ({ipa_size} Bytes)")
    print(f"  Version: {source['apps'][0]['versions'][0]['version']} "
          f"(Build {source['apps'][0]['versions'][0]['buildVersion']}, "
          f"iOS {source['apps'][0]['versions'][0]['minOSVersion']}+, "
          f"Datum {source['apps'][0]['versions'][0]['date']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
