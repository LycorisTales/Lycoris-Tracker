#!/usr/bin/env bash
# Run from the repository root after building LycorisTracker for Apple Silicon.
set -euo pipefail

if [[ $# != 3 || ! $2 =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?$ ]]; then
  echo "Usage: $0 <executable> <version without v> <output directory>" >&2
  exit 1
fi

lipo "$1" -verify_arch arm64
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
app="$work/LycorisTracker.app"
contents="$app/Contents"
icons="$work/LycorisTracker.iconset"
mkdir -p "$contents/MacOS" "$contents/Resources" "$icons" "$3"
install -m 755 "$1" "$contents/MacOS/LycorisTracker"

# Limit the icon set to the source resolution instead of storing enlarged copies.
for size in 16 32 128; do
  sips -z "$size" "$size" app/icons/icon.png --out "$icons/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" app/icons/icon.png --out "$icons/icon_${size}x${size}@2x.png" >/dev/null
done
cp app/icons/icon.png "$icons/icon_256x256.png"
iconutil -c icns "$icons" -o "$contents/Resources/LycorisTracker.icns"

# Keep both bundle versions numeric even for tags such as 1.0.0-beta.3.
version="${2%%-*}"
identifier="$(plutil -extract identifier raw -o - app/tauri.conf.json)"
minimum="$(plutil -extract bundle.macOS.minimumSystemVersion raw -o - app/tauri.conf.json)"
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>LycorisTracker</string>
  <key>CFBundleExecutable</key><string>LycorisTracker</string>
  <key>CFBundleIdentifier</key><string>$identifier</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>LycorisTracker.icns</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>$minimum</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>LycorisTracker reads the Lycoris Tales Data Feed when the game runs on another device on your network.</string>
</dict>
</plist>
PLIST
plutil -lint "$contents/Info.plist"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
ditto -c -k --keepParent "$app" "$3/LycorisTracker-macos-arm64.zip"
