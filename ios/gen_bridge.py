#!/usr/bin/env python3
"""Erzeugt ios/VenoraTuning/GeneratedBridgeScript.{h,m} aus ios/VenoraTuning/bridge.js.

Die JS-Brücke wird als ObjC-String in die App eingebettet und beim Start als
WKUserScript injiziert. So muss bridge.js nicht als eigene Bundle-Ressource gepflegt werden.
"""
import io
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "VenoraTuning", "bridge.js")
DST_H = os.path.join(HERE, "VenoraTuning", "GeneratedBridgeScript.h")
DST_M = os.path.join(HERE, "VenoraTuning", "GeneratedBridgeScript.m")

HEADER = """// Automatisch erzeugt aus ios/VenoraTuning/bridge.js durch ios/gen_bridge.py – nicht bearbeiten.
#import <Foundation/Foundation.h>

extern NSString * const VTBridgeScriptSource;
"""


def objc_literal(line: str) -> str:
    """Escaped eine Zeile JS als ObjC-Stringliteral (ohne Zeilenumbruch am Ende)."""
    out = []
    for ch in line:
        code = ord(ch)
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\t":
            out.append("\\t")
        elif ch == "\r":
            out.append("\\r")
        elif code < 0x20 or code == 0x7F:
            out.append("\\u%04x" % code)
        else:
            out.append(ch)
    return "".join(out)


def main() -> int:
    js = io.open(SRC, encoding="utf-8").read()
    if js.startswith("\n"):
        js = js.lstrip("\n")
    if not js.endswith("\n"):
        js += "\n"

    lines = js.split("\n")
    # Der letzte Eintrag ist leer (wegen des abschließenden Zeilenumbruchs).
    pieces = []
    for i, line in enumerate(lines):
        if i == len(lines) - 1:
            break
        pieces.append('    @"%s\\n"' % objc_literal(line))
    body = "\n".join(pieces)
    out = (
        "// Automatisch erzeugt aus ios/VenoraTuning/bridge.js durch ios/gen_bridge.py – nicht bearbeiten.\n"
        '#import "GeneratedBridgeScript.h"\n\n'
        "NSString * const VTBridgeScriptSource =\n"
        + body
        + ";\n"
    )
    io.open(DST_H, "w", encoding="utf-8", newline="\n").write(HEADER)
    io.open(DST_M, "w", encoding="utf-8", newline="\n").write(out)
    print(f"GeneratedBridgeScript.{{h,m}} geschrieben ({len(js)} Zeichen JS).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
