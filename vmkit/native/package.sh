#!/bin/sh
# Run from the app root after preparing its HTML, icon and notices.
# Usage: sh vmkit/native/package.sh Name 13.0 icon.icns main.swift [More.swift ...]
set -eu
name=$1
minimum=$2
icon=$3
shift 3
app="build/$name.app"
dir="$app/Contents"
cache="$PWD/build/ModuleCache"
mkdir -p "$dir/MacOS" "$dir/Resources" "$cache"
cp mac/Info.plist "$dir/"
cp "$icon" "$dir/Resources/$name.icns"
swiftc -target "$(uname -m)-apple-macosx$minimum" -module-cache-path "$cache" -O \
  -file-prefix-map "$PWD"=. "$@" vmkit/native/Recovery.swift -o "$dir/MacOS/$name"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
echo "Built $PWD/$app"
