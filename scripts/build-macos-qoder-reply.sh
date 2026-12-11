#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
state=${1:-${FEISHU_BRIDGE_HOME:-"$HOME/.feishu-agent-bridge"}}
app="$state/Qoder Feishu Desktop Reply.app"
if [ -e "$app" ]; then
  echo 'Qoder 桌面助手已存在。请保留已授权的版本，或使用其他数据目录。' >&2
  exit 1
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/qoder-feishu-reply.XXXXXX")
trap 'rm -r "$work"' EXIT
bundle="$work/Qoder Feishu Desktop Reply.app"
mkdir -p "$bundle/Contents/MacOS"
/usr/bin/swiftc -O -module-cache-path "$work/module-cache" \
  "$root/platform/macos/qoder-reply.swift" -o "$bundle/Contents/MacOS/qoder-reply"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.feishu-agent-bridge.qoder-desktop-reply</string>
<key>CFBundleName</key><string>Qoder Feishu Desktop Reply</string>
<key>CFBundleExecutable</key><string>qoder-reply</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
/usr/bin/codesign --force --sign - "$bundle"
/usr/bin/codesign --verify --strict "$bundle"
mkdir -p "$state"
mv "$bundle" "$app"
printf '%s\n' "$app"
