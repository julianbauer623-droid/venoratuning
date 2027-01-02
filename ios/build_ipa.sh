#!/usr/bin/env bash
# Baut die unsignierte arm64-IPA für AltStore / SideStore / Sideloadly – komplett unter Linux.
#
# Statt Xcode/macOS zu benötigen, kompiliert dieses Skript die Objective-C-App mit clang
# gegen den iPhoneOS-SDK (theos/sdks) und linkt sie mit ld64.lld. Die IPA wird nicht signiert;
# das übernimmt AltStore/Sideloadly mit der Apple-ID des Nutzers.
set -euo pipefail

IOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$IOS_DIR/.." && pwd)"
cd "$ROOT"

echo "== 1/5 Web-App und Bluetooth-Brücke erzeugen =="
python3 ios/bundle_web.py
python3 ios/gen_bridge.py

WORK="${IOS_BUILD_DIR:-$ROOT/ios/build}"
rm -rf "$WORK"
mkdir -p "$WORK/obj"

SDK_VERSION="16.5"
SDK_URL="https://github.com/theos/sdks/releases/download/master-146e41f/iPhoneOS${SDK_VERSION}.sdk.tar.xz"
if [ -n "${IOS_SDK_DIR:-}" ] && [ -d "${IOS_SDK_DIR}" ]; then
  SDK="$IOS_SDK_DIR"
else
  SDK_CACHE="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/venora-ios-sdk"
  SDK="$SDK_CACHE/iPhoneOS${SDK_VERSION}.sdk"
  if [ ! -d "$SDK/System/Library/Frameworks/UIKit.framework" ]; then
    mkdir -p "$SDK_CACHE"
    echo "== iPhoneOS-SDK ${SDK_VERSION} herunterladen =="
    curl -fsSL --retry 3 -o "$SDK_CACHE/sdk.tar.xz" "$SDK_URL"
    tar -xJf "$SDK_CACHE/sdk.tar.xz" -C "$SDK_CACHE"
  fi
fi
test -d "$SDK/System/Library/Frameworks/UIKit.framework"
test -d "$SDK/System/Library/Frameworks/WebKit.framework"
test -f "$SDK/usr/lib/libSystem.tbd"
test -d "$SDK/usr/include"

CLANG="${CLANG:-clang}"
if ! command -v "$CLANG" >/dev/null 2>&1; then
  echo "FEHLER: clang nicht gefunden." >&2
  exit 1
fi
LD64="${LD64:-}"
if [ -z "$LD64" ]; then
  LD64="$(command -v ld64.lld || true)"
fi
if [ -z "$LD64" ]; then
  for candidate in /usr/lib/llvm-*/bin/ld64.lld /usr/local/opt/llvm/bin/ld64.lld; do
    if [ -x "$candidate" ]; then
      LD64="$candidate"
      break
    fi
  done
fi
if [ -z "$LD64" ]; then
  echo "FEHLER: ld64.lld nicht gefunden (Paket 'lld' installieren)." >&2
  exit 1
fi
echo "clang: $("$CLANG" --version | head -n 1)"
echo "ld64.lld: $LD64"
echo "SDK: $SDK"

echo "== 2/5 Objective-C-Quellen kompilieren =="
COMMON_FLAGS=(
  -target arm64-apple-ios15.0
  -isysroot "$SDK"
  -F "$SDK/System/Library/Frameworks"
  -fobjc-arc
  -fobjc-exceptions
  -fblocks
  -O2
  -Wall
  -Wextra
  -Wno-unused-parameter
  -Wno-deprecated-declarations
  -I "$IOS_DIR/VenoraTuning"
)

for src in "$IOS_DIR"/VenoraTuning/*.m; do
  name="$(basename "${src%.m}")"
  echo "  kompiliere $name.m"
  "$CLANG" "${COMMON_FLAGS[@]}" -c "$src" -o "$WORK/obj/$name.o"
done

echo "== 3/5 Linken (arm64, unsigniert) =="
APP="$WORK/Payload/VenoraTuning.app"
mkdir -p "$APP"
"$LD64" \
  -arch arm64 \
  -platform_version ios 15.0 15.0 \
  -syslibroot "$SDK" \
  -F "$SDK/System/Library/Frameworks" \
  -L "$SDK/usr/lib" \
  -o "$APP/VenoraTuning" \
  "$WORK/obj"/*.o \
  -framework UIKit \
  -framework Foundation \
  -framework CoreBluetooth \
  -framework WebKit \
  -framework CoreGraphics \
  -framework QuartzCore \
  -framework Security \
  -lobjc \
  -lSystem

echo "== 4/5 Bundle zusammenstellen =="
cp "$IOS_DIR/VenoraTuning/Info.plist" "$APP/Info.plist"
cp "$IOS_DIR/VenoraTuning/AppIcon60x60@2x.png" "$APP/AppIcon60x60@2x.png"
cp "$IOS_DIR/VenoraTuning/AppIcon60x60@3x.png" "$APP/AppIcon60x60@3x.png"
cp -R "$IOS_DIR/web" "$APP/web"

test -f "$APP/web/index.html"
test -f "$APP/web/js/app.bundle.js"
test -f "$APP/web/css/style.css"
test -f "$APP/web/assets/icon-192.png"
test -f "$APP/web/offline.html"
if grep -q 'type="module"' "$APP/web/index.html"; then
  echo "FEHLER: index.html enthält noch ES-Module." >&2
  exit 1
fi
grep -q '<script src="js/app.bundle.js"></script>' "$APP/web/index.html"

python3 - "$APP/Info.plist" "$APP/VenoraTuning" <<'PY'
import os, plistlib, sys

plist_path, binary_path = sys.argv[1], sys.argv[2]
with open(plist_path, "rb") as f:
    info = plistlib.load(f)

expected = {
    "CFBundleIdentifier": "org.venoratuning.app",
    "CFBundleDisplayName": "VenoraTuning",
    "CFBundleExecutable": "VenoraTuning",
    "CFBundleShortVersionString": "1.3.1",
    "MinimumOSVersion": "15.0",
}
for key, value in expected.items():
    if info.get(key) != value:
        sys.exit(f"Info.plist: {key} ist {info.get(key)!r}, erwartet {value!r}")
for key, value in info.items():
    if isinstance(value, str) and "$(" in value:
        sys.exit(f"Info.plist: unaufgelöster Platzhalter in {key}: {value!r}")
if not info.get("NSBluetoothAlwaysUsageDescription"):
    sys.exit("Info.plist: NSBluetoothAlwaysUsageDescription fehlt")

with open(binary_path, "rb") as f:
    magic = f.read(4)
if magic not in (b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf"):
    sys.exit(f"Kein Mach-O-64-Binary (Magic {magic!r})")
print("Info.plist und Mach-O-Binary geprüft.")
PY

if command -v file >/dev/null 2>&1; then
  file "$APP/VenoraTuning"
fi

echo "== 5/5 IPA packen =="
rm -f "$WORK/VenoraTuning.ipa"
(
  cd "$WORK"
  zip -qry -9 VenoraTuning.ipa Payload
)
ls -lh "$WORK/VenoraTuning.ipa"
echo "Fertig: $WORK/VenoraTuning.ipa"
