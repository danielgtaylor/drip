#!/bin/sh
# Check the packaged app before creating any release assets.
set -eu
name=$1
archive=$2
smoke=${3:---smoke}
app="build/$name.app"
version=$(node -p 'require("./package.json").version')
fail() { echo "$1" >&2; exit 1; }
built=$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist") ||
  fail "Can't read the version of $app: ${built:-no Info.plist value}"
[ "$version" = "$built" ] ||
  fail "Version mismatch: package.json has $version, $app has $built. Update mac/Info.plist or package.json and rebuild."
[ -z "${GITHUB_REF_NAME:-}" ] || [ "$GITHUB_REF_NAME" = "v$version" ] ||
  fail "Tag mismatch: expected v$version, found $GITHUB_REF_NAME."
codesign --verify --deep --strict "$app"
"$app/Contents/MacOS/$name" "$smoke" || fail "$name failed its launch test ($smoke)."
ditto -c -k --norsrc --noextattr --keepParent "$app" "$archive"
shasum -a 256 "$archive" > "$archive.sha256"
