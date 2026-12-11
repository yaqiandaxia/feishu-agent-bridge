#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
state=${1:-${FEISHU_BRIDGE_HOME:-"$HOME/.feishu-agent-bridge"}}
app="$state/Codex Feishu Stop.app"
if [ -e "$app" ]; then
  echo '停止助手已存在。请保留已授权的版本，或使用其他数据目录。' >&2
  exit 1
fi
mkdir -p "$app/Contents/MacOS"
/usr/bin/swiftc -O "$root/platform/macos/stop-desktop.swift" -o "$app/Contents/MacOS/stop-desktop"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.yangqin.codex-feishu-stop</string>
<key>CFBundleName</key><string>Codex Feishu Stop</string>
<key>CFBundleExecutable</key><string>stop-desktop</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --strict "$app"
printf '%s\n' "$app"
