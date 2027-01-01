#!/usr/bin/env bash
set -euo pipefail

APP_PATH="${1:-src-tauri/target/release/bundle/macos/PHI.app}"
APP_VERSION="$(node -p "require('./src-tauri/tauri.conf.json').version")"
ARCH="$(uname -m)"
if [[ "$ARCH" == "arm64" ]]; then
  DMG_ARCH="aarch64"
else
  DMG_ARCH="$ARCH"
fi
DMG_PATH="${2:-src-tauri/target/release/bundle/dmg/PHI_${APP_VERSION}_${DMG_ARCH}.dmg}"
ENTITLEMENTS="src-tauri/entitlements.plist"

if [[ ! -d "$APP_PATH" ]]; then
  echo "App bundle not found: $APP_PATH" >&2
  exit 1
fi

if [[ ! -f "$ENTITLEMENTS" ]]; then
  echo "Entitlements file not found: $ENTITLEMENTS" >&2
  exit 1
fi

IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -n 1 || true)"
fi

sign_binary() {
  local target="$1"
  if [[ -n "$IDENTITY" ]]; then
    codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$IDENTITY" "$target"
  else
    codesign --force --entitlements "$ENTITLEMENTS" --sign - "$target"
  fi
}

if [[ -n "$IDENTITY" ]]; then
  echo "Signing $APP_PATH with Developer ID: $IDENTITY (entitlements: $ENTITLEMENTS)"
else
  echo "No Developer ID certificate found; applying complete ad-hoc signature to $APP_PATH (entitlements: $ENTITLEMENTS)"
fi

# 先按由内而外的顺序签 sidecar / 嵌套可执行文件，避免 --deep 抹掉 entitlements
for bin in "$APP_PATH/Contents/MacOS/phi-node" "$APP_PATH/Contents/MacOS/phi-subscriptions"; do
  if [[ -f "$bin" ]]; then
    echo "Signing sidecar: $bin"
    sign_binary "$bin"
  fi
done

sign_binary "$APP_PATH"

echo "Verifying signature..."
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

if [[ "${SKIP_DMG:-0}" != "1" ]]; then
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  cp -R "$APP_PATH" "$TMP_DIR/PHI.app"
  ln -s /Applications "$TMP_DIR/Applications"
  rm -f "$DMG_PATH"
  echo "Rebuilding DMG: $DMG_PATH"
  hdiutil create -volname "PHI" -srcfolder "$TMP_DIR" -ov -format UDZO "$DMG_PATH"
  echo "DMG ready: $DMG_PATH"
fi
