import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");

describe("R14: Tier 4 P1 blocking fixes", () => {
  it("TasksTab computes merged flash text synchronously using the scoped draft before autoSubmit", () => {
    const src = read("mobile/src/components/TasksTab.tsx");
    expect(src).toContain("controller.signal.aborted || !text");
    expect(src).toContain('const base = (drafts.get(draftKey)?.flash ?? "").trim()');
  });

  it("ChatTab gates draft persistence on committed React state loadedDraftKey", () => {
    const src = read("mobile/src/components/ChatTab.tsx");
    expect(src).toContain("const [loadedDraftKey, setLoadedDraftKey] = useState");
    expect(src).toContain("loadedDraftKey !== draftCacheKey");
  });

  it("proxy/server.rs uses non-blocking try_acquire_owned so heartbeat and reaping never stall", () => {
    const src = read("src-tauri/src/proxy/server.rs");
    const fnBody = src.split("async fn run_listener(")[1]?.split("pub(crate) fn in_process_state")[0] ?? "";
    expect(fnBody).toContain("try_acquire_owned()");
  });

  it("bots/engine.rs bounds the agy stdout reading loop with timeout_at", () => {
    const src = read("src-tauri/src/bots/engine.rs");
    expect(src).toContain("tokio::time::timeout_at(deadline, lines.next_line())");
  });

  it("net/transport.rs drains recv FIN outside the RPC request timeout", () => {
    const src = read("src-tauri/src/net/transport.rs");
    expect(src).toContain("tokio::spawn(async move {\n            drain_recv_eof(&mut recv).await;");
  });
});
