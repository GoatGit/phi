import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const sha256 = (rel: string) =>
  crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");

describe("RSI Cut R7: mobile app icons match desktop PHI brand icons", () => {
  it("matches main app icon PNGs and iOS AppIcon-512@2x.png byte-for-byte", () => {
    expect(sha256("mobile/src-tauri/icons/icon.png")).toBe(
      sha256("src-tauri/icons/phi/icon.png"),
    );
    expect(sha256("mobile/src-tauri/icons/128x128@2x.png")).toBe(
      sha256("src-tauri/icons/phi/128x128@2x.png"),
    );
    expect(
      sha256(
        "mobile/src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png",
      ),
    ).toBe(sha256("src-tauri/icons/phi/ios/AppIcon-512@2x.png"));
    expect(
      sha256(
        "mobile/src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/AppIcon-60x60@3x.png",
      ),
    ).toBe(sha256("src-tauri/icons/phi/ios/AppIcon-60x60@3x.png"));
  });
});
