#!/bin/sh
# Check the packaged app before creating any release assets.
set -eu
name=$1
archive=$2
smoke=${3:---smoke}
app="build/$name.app"
version=$(node -p 'require("./package.json").version')
test "$version" = "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
if [ -n "${GITHUB_REF_NAME:-}" ]; then test "$GITHUB_REF_NAME" = "v$version"; fi
codesign --verify --deep --strict "$app"
"$app/Contents/MacOS/$name" "$smoke"
ditto -c -k --norsrc --noextattr --keepParent "$app" "$archive"
shasum -a 256 "$archive" > "$archive.sha256"
