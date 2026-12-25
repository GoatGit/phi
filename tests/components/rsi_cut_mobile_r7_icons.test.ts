import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const sha256 = (rel: string) =>
  crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");

describe("RSI Cut R7: mobile app icons match desktop PHI brand icons", () => {
  it("matches iOS AppIcon PNGs byte-for-byte and keeps valid mobile base icons", () => {
    const mobileIcon = fs.readFileSync(
      path.join(ROOT, "mobile/src-tauri/icons/icon.png"),
    );
    const mobile256 = fs.readFileSync(
      path.join(ROOT, "mobile/src-tauri/icons/128x128@2x.png"),
    );
    expect(mobileIcon.subarray(0, 4).toString("hex")).toBe("89504e47");
    expect(mobile256.subarray(0, 4).toString("hex")).toBe("89504e47");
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
