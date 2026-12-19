#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
APP="build/Drip.app/Contents"
mkdir -p "$APP/MacOS" "$APP/Resources" build/ModuleCache
export CLANG_MODULE_CACHE_PATH="$PWD/build/ModuleCache"
if [ ! -e "$APP/Resources/Drip.icns" ] || [ mac/icon.swift -nt "$APP/Resources/Drip.icns" ] || [ mac/Mark.png -nt "$APP/Resources/Drip.icns" ]; then
  swift mac/icon.swift
  iconutil --convert icns build/Drip.iconset --output "$APP/Resources/Drip.icns"
fi
npm run build
cp mac/Info.plist "$APP"
cp LICENSE dist/ThirdPartyNotices.txt "$APP/Resources/"
node mac/bundle.mjs
swiftc -target "$(uname -m)-apple-macosx13.0" -module-cache-path "$CLANG_MODULE_CACHE_PATH" -O -file-prefix-map "$PWD"=. mac/main.swift -o "$APP/MacOS/Drip"
codesign --force --sign - "build/Drip.app"
touch build/Drip.app
echo "Built $PWD/build/Drip.app"
