#!/usr/bin/env bash
set -euo pipefail

APP_PATH="${1:-src-tauri/target/release/bundle/macos/PHI.app}"
DMG_PATH="${2:-src-tauri/target/release/bundle/dmg/PHI_1.3.0_aarch64.dmg}"

if [[ ! -d "$APP_PATH" ]]; then
  echo "App bundle not found: $APP_PATH" >&2
  exit 1
fi

IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -n 1 || true)"
fi

if [[ -n "$IDENTITY" ]]; then
  echo "Signing $APP_PATH with Developer ID: $IDENTITY"
  codesign --force --deep --options runtime --timestamp --sign "$IDENTITY" "$APP_PATH"
else
  echo "No Developer ID certificate found; applying complete ad-hoc signature to $APP_PATH"
  codesign --force --deep --sign - "$APP_PATH"
fi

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
