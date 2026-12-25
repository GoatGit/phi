import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const WT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WT, rel), "utf8");

describe("RSI Cut V5-R1: Android voice permission, keyboard viewport, voice lifecycle & contrast", () => {
  it("declares MODIFY_AUDIO_SETTINGS and adjustResize in AndroidManifest.xml and interactive-widget in index.html", () => {
    const manifest = read("mobile/src-tauri/gen/android/app/src/main/AndroidManifest.xml");
    expect(manifest).toContain("android.permission.RECORD_AUDIO");
    expect(manifest).toContain("android.permission.MODIFY_AUDIO_SETTINGS");
    expect(manifest).toContain('android:windowSoftInputMode="adjustResize"');

    const html = read("mobile/index.html");
    expect(html).toContain("interactive-widget=resizes-content");
  });

  it("hardens useVoiceRecorder against unmount/double-tap leaks, suspended iOS AudioContext, and hung transcribe fetches", () => {
    const vr = read("mobile/src/lib/useVoiceRecorder.ts");
    expect(vr).toMatch(/mountedRef/);
    expect(vr).toMatch(/startingRef/);
    expect(vr).toMatch(/recordingRef/);
    expect(vr).toMatch(/\.resume\s*\(/);
    expect(vr).toMatch(/AbortController/);
    expect(vr).toMatch(/signal\??:\s*AbortSignal/);
    expect(vr).toMatch(/\bcancel\b/);
    // Must not hardcode 0.1.2 without fallback / or keep track cleanup on AudioContext failure
    expect(vr).toMatch(/catch[\s\S]{0,200}getTracks\(\)\.forEach/);
  });

  it("moves voiceError inside .pm-pill-dock with theme token, shows recording timer/cancel, unifies Mic import, and fixes disabled/stop styles", () => {
    const chat = read("mobile/src/components/ChatTab.tsx");
    const css = read("mobile/src/styles.css");

    // Mic must come from phiIconSet rather than raw lucide-react import
    expect(chat).not.toMatch(/from\s+["']lucide-react["']/);
    expect(chat).toMatch(/import\s*\{[\s\S]*?\bMic\b[\s\S]*?\}\s*from\s*["']\.\/icons\/phiIconSet["']/);

    // Abort in-flight transcription and clear voiceError on target change
    const wave = read("mobile/src/components/VoiceWaveformBar.tsx");
    expect(chat).toMatch(/transcribeAbortRef/);
    expect(chat + wave).toContain("取消录音");

    // Preserve send button when draft/attachments exist and Mic when empty
    expect(chat).toContain('enterKeyHint="send"');
    expect(chat).toContain('aria-label="发送消息"');

    // voiceError must live inside .pm-pill-dock, not hardcoded #ef4444 outside
    expect(chat).not.toContain('color: "#ef4444"');
    const dockIdx = chat.indexOf('className="pm-pill-dock"');
    const errIdx = chat.indexOf("{voiceError && (");
    const sheetIdx = chat.indexOf("<BottomSheet");
    expect(dockIdx).toBeGreaterThan(-1);
    expect(errIdx).toBeGreaterThan(dockIdx);
    expect(errIdx).toBeLessThan(sheetIdx);

    // Disabled pill icon style & accessible dark stop button contrast
    expect(css).toMatch(/\.pm-pill-icon:disabled\s*\{/);
    expect(css).toMatch(/\.pm-pill-stop\s*\{[^}]*#dc2626/);
  });
});
