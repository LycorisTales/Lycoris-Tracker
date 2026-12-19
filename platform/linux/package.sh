#!/usr/bin/env bash
# From the repository root: bash platform/linux/package.sh BINARY VERSION OUTPUT_DIR
set -euo pipefail

binary=${1:?missing LycorisTracker executable}
version=${2:?missing version without leading v}
out=${3:?missing output directory}
if [[ $(dpkg --print-architecture) != amd64 ]]; then
  echo "Build the x64 package on an amd64 runner." >&2
  exit 1
fi

# Debian sorts a tilde before the final release, e.g. 1.0.0~rc.1 < 1.0.0.
version=${version/-/\~}
dpkg --validate-version "$version"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
root="$stage/pkg"
desktop=usr/share/applications/com.lycoristales.tracker.desktop
icon=usr/share/icons/hicolor/256x256/apps/LycorisTracker.png
install -Dm755 "$binary" "$root/usr/bin/LycorisTracker"
install -Dm644 app/icons/icon.png "$root/$icon"
mkdir -p "$root/usr/share/applications" "$root/DEBIAN" "$stage/debian" "$out"
cat > "$root/$desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=LycorisTracker
Comment=Track recruits in Lycoris Tales
Exec=LycorisTracker
Icon=LycorisTracker
Terminal=false
Categories=Game;
EOF

# Generate dependencies from the linked libraries on the baseline distribution.
printf 'Source: lycoris-tracker\n\nPackage: lycoris-tracker\nArchitecture: amd64\n' > "$stage/debian/control"
deps=$(cd "$stage" && dpkg-shlibdeps -O pkg/usr/bin/LycorisTracker)
[[ $deps == shlibs:Depends=*libwebkit2gtk-4.1-0* ]] || {
  echo "Missing WebKitGTK 4.1 dependency in $deps" >&2
  exit 1
}
cat > "$root/DEBIAN/control" <<EOF
Package: lycoris-tracker
Version: $version
Architecture: amd64
Section: games
Priority: optional
Maintainer: LycorisTales <335792178+LycorisTales@users.noreply.github.com>
Depends: ${deps#shlibs:Depends=}
Description: Live recruit tracker for Lycoris Tales
EOF

deb="$out/LycorisTracker-linux-x64.deb"
dpkg-deb --root-owner-group -Zxz --build "$root" "$deb"
dpkg-deb --extract "$deb" "$stage/check"
desktop-file-validate "$stage/check/$desktop"
test -x "$stage/check/usr/bin/LycorisTracker"
cmp "$binary" "$stage/check/usr/bin/LycorisTracker"
cmp app/icons/icon.png "$stage/check/$icon"
