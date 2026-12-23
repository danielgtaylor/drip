#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
APP="build/Drip.app/Contents"
mkdir -p "$APP/MacOS" "$APP/Resources" build/ModuleCache
export CLANG_MODULE_CACHE_PATH="$PWD/build/ModuleCache"
if [ ! -e "build/Drip.icns" ] || [ mac/icon.swift -nt "build/Drip.icns" ] || [ mac/Mark.png -nt "build/Drip.icns" ]; then
  swift mac/icon.swift
  iconutil --convert icns build/Drip.iconset --output "build/Drip.icns"
fi
npm run build
cp LICENSE dist/ThirdPartyNotices.txt "$APP/Resources/"
node mac/bundle.mjs
sh vmkit/native/package.sh Drip 13.0 build/Drip.icns mac/main.swift
