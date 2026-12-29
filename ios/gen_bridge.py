#!/usr/bin/env python3
"""Erzeugt ios/VenoraTuning/GeneratedBridgeScript.swift aus ios/VenoraTuning/bridge.js.

Die JS-Brücke wird als Swift-Raw-String in die App eingebettet und beim Start als
WKUserScript injiziert. So muss bridge.js nicht als eigene Bundle-Ressource gepflegt werden.
"""
import io
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "VenoraTuning", "bridge.js")
DST = os.path.join(HERE, "VenoraTuning", "GeneratedBridgeScript.swift")


def main() -> int:
    js = io.open(SRC, encoding="utf-8").read()
    if '"""#' in js:
        sys.exit('bridge.js enthält die Sequenz """# – Raw-String-Begrenzer in gen_bridge.py anpassen.')
    if js.startswith("\n"):
        js = js.lstrip("\n")
    if not js.endswith("\n"):
        js += "\n"
    out = (
        "// Automatisch erzeugt aus ios/VenoraTuning/bridge.js durch ios/gen_bridge.py – nicht bearbeiten.\n"
        "enum BridgeScript {\n"
        "    static let source = #\"\"\"\n"
        + js
        + "\"\"\"#\n"
        "}\n"
    )
    io.open(DST, "w", encoding="utf-8", newline="\n").write(out)
    print(f"GeneratedBridgeScript.swift geschrieben ({len(js)} Zeichen JS).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
