import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const ROOT = "/Volumes/HD2/AI/phi";
const DIST = path.join(ROOT, "dist");
const OUT = path.join(ROOT, "website/assets/shots");
const TMP = "/tmp/phi-website-shots";
const CHROME =
  "/Users/yanghuaiyuan/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const now = Date.now();
const DEMO = {
  bots: [
    { id: "lead", name: "Lead", avatar: "avatar-07", description: "总管 · 拆解分工与任务编排", appId: "claude", prompt: "", model: "claude-sonnet-4-5" },
    { id: "arch", name: "架构师", avatar: "avatar-12", description: "系统设计与边界审查", appId: "claude", prompt: "", model: "claude-opus-4-5" },
    { id: "rev", name: "检查员", avatar: "avatar-08", description: "对抗式评审与回归测试", appId: "codex", prompt: "", model: "gpt-5-codex" },
    { id: "pm", name: "产品经理", avatar: "avatar-09", description: "需求拆解与验收标准", appId: "gemini", prompt: "", model: "gemini-2.5-pro" },
  ],
  groups: [
    { id: "grp-review", name: "方案评审", description: "同题竞跑与接力评审", avatar: "", mode: "arena", memberBotIds: ["lead", "arch", "rev", "pm"], leadBotId: "lead", maxHops: 4, defaultWorkspace: "/Volumes/HD2/AI/phi", pinned: true, createdAt: now - 86400000, updatedAt: now - 300000 },
  ],
  threads: [
    { id: "t-1", targetKind: "bot", targetId: "lead", title: "PHI 本地网关 CLI 与多端中心", workspaceRoot: "/Volumes/HD2/AI/phi", createdAt: now - 7200000, updatedAt: now - 60000 },
    { id: "t-2", targetKind: "bot", targetId: "lead", title: "纯 TUI 主题键盘导航打磨", workspaceRoot: "/Volumes/HD2/AI/phi", createdAt: now - 3600000, updatedAt: now - 120000 },
  ],
  messages: [
    {
      id: "m-1", threadId: "t-1", senderKind: "user", senderBotId: null, senderName: "你",
      content: "帮我检查 phi 开源仓库的本地网关入口，让任意 CLI / IDE 都能零侵入接进来。",
      attachments: [], status: "done", hopIndex: 0, durationMs: null, createdAt: now - 180000,
    },
    {
      id: "m-2", threadId: "t-1", senderKind: "bot", senderBotId: "lead", senderName: "Lead",
      content: [
        "已完成审查与落地，直接复用现有 `ProxyServer`（零 GUI / 无 `AppHandle`），没有复制第二套转发逻辑：",
        "",
        "- `phi gateway start --port 15821`：前台启动完整四协议本地网关（强制回环地址校验）",
        "- `eval \"$(phi gateway env)\"`：复用 `~/.phi/local-tokens.json`，一键注入 Claude / Codex / Gemini 环境变量",
        "- `phi daemon start --with-gateway`：无头守护进程常驻托管，适合 Mac mini 与 Linux 服务器",
        "",
        "| 指标 | 当前值 | 状态 |",
        "| --- | --- | --- |",
        "| 故障切换救回 | 14 次 | 已自动兜底 |",
        "| 缓存命中率 | 68.4% | 显著降本 |",
        "| 请求成功率 | 99.6% | 稳定在线 |",
        "",
        "### 下一步建议",
        "1. 运行 `cargo test --lib -- daemon::tests cli::tests` 验证全部单测",
        "2. 在托盘「网关」页查看实时 4 列韧性指标条（请求 / 花费 / 救回 / 可靠性）",
      ].join("\n"),
      attachments: [], status: "done", hopIndex: 0, durationMs: 2430, createdAt: now - 120000,
    },
  ],
  workspaces: [
    { root: "/Volumes/HD2/AI/phi", name: "phi", projectName: "phi", statuses: ["Backlog", "In Progress", "Review", "Done"], defaultStatus: "Backlog", taskPrefix: "PHI", valid: true, error: null, isGitRepo: true, missing: false },
  ],
  inbox: [
    { root: "/Volumes/HD2/AI/phi", workspaceName: "phi", task: { id: "PHI-42", title: "补齐 phi gateway 独立命令与单测", status: "Review", assignee: "arch", labels: [], priority: "high" }, run: { state: "done", startedAt: now - 420000 } },
    { root: "/Volumes/HD2/AI/phi", workspaceName: "phi", task: { id: "PHI-43", title: "优化纯 TUI 主题焦点卫生与状态栏", status: "In Progress", assignee: "rev", labels: [], priority: "medium" }, run: { state: "working", startedAt: now - 95000 } },
  ],
  nodes: [
    { nodeId: "a1b2c3d4e5f678901234567890abcdef1234567890abcdef", displayName: "Mac-mini.local", platform: "macos", pairedAtMs: now - 864000000, permissions: { chat: true, tasks: true, terminal: true, connectors: true }, lastSeenMs: now - 1000, lastRttMs: 18, lastPath: "direct" },
    { nodeId: "b2c3d4e5f678901234567890abcdef1234567890abcdef01", displayName: "iPhone-16-Pro", platform: "ios", pairedAtMs: now - 600000000, permissions: { chat: true, tasks: true, terminal: false, connectors: true }, lastSeenMs: now - 3000, lastRttMs: 42, lastPath: "direct" },
    { nodeId: "c3d4e5f678901234567890abcdef1234567890abcdef0102", displayName: "Pixel-9", platform: "android", pairedAtMs: now - 400000000, permissions: { chat: true, tasks: true, terminal: false, connectors: false }, lastSeenMs: now - 5000, lastRttMs: 56, lastPath: "direct" },
  ],
  remoteBots: [
    { id: "r-lead", nodeId: "a1b2c3d4e5f678901234567890abcdef1234567890abcdef", nodeName: "Mac-mini.local", name: "Lead", avatar: "avatar-07", description: "远端总管节点", appId: "claude", model: "claude-sonnet-4-5" },
    { id: "r-rev", nodeId: "a1b2c3d4e5f678901234567890abcdef1234567890abcdef", nodeName: "Mac-mini.local", name: "检查员", avatar: "avatar-08", description: "CI 与回归验证", appId: "codex", model: "gpt-5-codex" },
  ],
  remoteWorkspaces: [
    { nodeId: "a1b2c3d4e5f678901234567890abcdef1234567890abcdef", nodeName: "Mac-mini.local", root: "/Volumes/HD2/AI/phi", name: "phi", branch: "main", isGitRepo: true },
  ],
  summary: {
    totalRequests: 1284, totalCost: "4.820000", totalInputTokens: 820400, totalOutputTokens: 194200,
    totalCacheCreationTokens: 126000, totalCacheReadTokens: 1775200, successRate: 99.6,
    realTotalTokens: 2915800, cacheHitRate: 0.684,
  },
  routeSummary: {
    requests: 1284, completed: 1279, failed: 5, interrupted: 0, failovers: 14,
    inputTokens: 820400, outputTokens: 194200, unknownUsage: 0, estimatedCost: "4.82",
    unknownCost: 0, classifierCalls: 0, classifierCost: "0", classifierUnknownCost: 0,
    p50LatencyMs: 1120, p95LatencyMs: 2890,
  },
  trends: Array.from({ length: 7 }, (_, i) => {
    const inp = [92000, 108000, 124000, 111000, 136000, 121000, 128400][i];
    const out = [21000, 26000, 29000, 27000, 32000, 28000, 31200][i];
    const cr = [188000, 224000, 271000, 240000, 298000, 262000, 292200][i];
    return {
      date: `2026-12-${19 + i}`,
      requestCount: [142, 168, 195, 174, 210, 189, 206][i],
      totalTokens: inp + out + 18000 + cr,
      totalInputTokens: inp,
      totalOutputTokens: out,
      totalCacheCreationTokens: 18000,
      totalCacheReadTokens: cr,
      totalCost: ["0.54", "0.63", "0.72", "0.66", "0.80", "0.71", "0.76"][i],
    };
  }),
  logs: [
    { requestId: "req-1", providerId: "primary", providerName: "Anthropic", appType: "claude", model: "claude-sonnet-4-5", costMultiplier: "1", inputTokens: 2480, outputTokens: 612, cacheReadTokens: 18400, cacheCreationTokens: 1200, inputCostUsd: "0.0074", outputCostUsd: "0.0092", cacheReadCostUsd: "0.0055", cacheCreationCostUsd: "0.0045", totalCostUsd: "0.0266", isStreaming: true, latencyMs: 1120, firstTokenMs: 420, durationMs: 1120, statusCode: 200, createdAt: Math.floor(now / 1000) - 45, dataSource: "proxy" },
    { requestId: "req-2", providerId: "backup", providerName: "Codex Backup", appType: "codex", model: "gpt-5-codex", costMultiplier: "1", inputTokens: 1820, outputTokens: 480, cacheReadTokens: 12600, cacheCreationTokens: 0, inputCostUsd: "0.0045", outputCostUsd: "0.0068", cacheReadCostUsd: "0.0021", cacheCreationCostUsd: "0", totalCostUsd: "0.0134", isStreaming: true, latencyMs: 980, firstTokenMs: 360, durationMs: 980, statusCode: 200, createdAt: Math.floor(now / 1000) - 180, dataSource: "proxy" },
    { requestId: "req-3", providerId: "primary", providerName: "Gemini Route", appType: "gemini", model: "gemini-2.5-pro", costMultiplier: "1", inputTokens: 3100, outputTokens: 890, cacheReadTokens: 21500, cacheCreationTokens: 0, inputCostUsd: "0.0039", outputCostUsd: "0.0089", cacheReadCostUsd: "0.0018", cacheCreationCostUsd: "0", totalCostUsd: "0.0146", isStreaming: true, latencyMs: 1340, firstTokenMs: 510, durationMs: 1340, statusCode: 200, createdAt: Math.floor(now / 1000) - 420, dataSource: "proxy" },
  ],
  now,
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

function buildShim(theme) {
  const dataJson = JSON.stringify(DEMO);
  const themeJson = JSON.stringify(theme);
  return `<script>
(function () {
  var D = ${dataJson};
  var T = ${themeJson};
  var cbId = 1;
  var cbs = new Map();
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: function (fn, once) {
      var id = cbId++;
      cbs.set(id, function (arg) { if (fn) fn(arg); if (once) cbs.delete(id); });
      return id;
    },
    unregisterCallback: function (id) { cbs.delete(id); },
    convertFileSrc: function (p) { return p; },
    invoke: function (cmd, args) {
      args = args || {};
      if (cmd === "plugin:event|listen") return Promise.resolve(1);
      if (cmd === "plugin:event|unlisten") return Promise.resolve();
      if (cmd === "plugin:app|version") return Promise.resolve("2.0.4");
      if (cmd === "plugin:window|set_decorations" || cmd === "set_window_theme" || cmd === "plugin:log|log") return Promise.resolve();
      if (cmd === "get_init_error" || cmd === "get_skills_migration_result" || cmd === "take_tray_navigation" || cmd === "get_app_config_dir_override") return Promise.resolve(null);
      if (cmd === "get_migration_result") return Promise.resolve(false);
      if (cmd === "tray_app_page_seen") return Promise.resolve(true);
      if (cmd === "get_settings") return Promise.resolve({
        showInTray: true, minimizeToTrayOnClose: true, language: "zh",
        currentProviderClaude: "default", currentProviderCodex: "default", currentProviderGemini: "default",
        enableClaudePluginIntegration: false, enableLocalProxy: true,
        autoFailoverEnabled: true, proxyPort: 15821, hasCompletedOnboarding: true,
        firstRunNoticeConfirmed: true, newLayoutNoticeConfirmed: true,
        whatsNewSeenVersion: "2.0.4",
      });
      if (cmd === "bots_list") return Promise.resolve(D.bots);
      if (cmd === "bot_groups_list") return Promise.resolve(D.groups);
      if (cmd === "bot_threads_list" || cmd === "bot_threads_for_workspace") return Promise.resolve(D.threads);
      if (cmd === "bot_messages_list") return Promise.resolve(D.messages);
      if (cmd === "bot_workspace_status") return Promise.resolve({ isGitRepo: true, branch: "main", dirtyCount: 0 });
      if (cmd === "bot_engine_catalog") return Promise.resolve([
        { appId: "claude", label: "Claude Code", models: ["claude-sonnet-4-5", "claude-opus-4-5"], available: true },
        { appId: "codex", label: "Codex", models: ["gpt-5-codex"], available: true },
      ]);
      if (cmd === "task_workspaces") return Promise.resolve(D.workspaces);
      if (cmd === "task_inbox" || cmd === "list_inbox_tasks") return Promise.resolve(D.inbox);
      if (cmd === "net_status") return Promise.resolve({
        running: true,
        nodeId: "local0123456789abcdef0123456789abcdef0123456789ab",
        displayName: "MacBook-Pro.local",
        platform: "macos",
        listening: true,
        relayUrl: "phi-net",
        error: null,
      });
      if (cmd === "net_nodes_list") return Promise.resolve(D.nodes);
      if (cmd === "net_all_remote_bots") return Promise.resolve(D.remoteBots);
      if (cmd === "net_all_remote_groups") return Promise.resolve([]);
      if (cmd === "net_all_remote_workspaces") return Promise.resolve(D.remoteWorkspaces);
      if (cmd === "net_all_remote_engines") return Promise.resolve([]);
      if (cmd === "net_ping_node") return Promise.resolve({ ok: true, rttMs: 18, path: "direct" });
      if (cmd === "get_proxy_status") return Promise.resolve({
        running: true, address: "127.0.0.1", port: 15821, total_requests: 1284,
        success_requests: 1279, failed_requests: 5, success_rate: 99.6, failover_count: 14,
        active_connections: 1, uptime_seconds: 18420, active_targets: [],
      });
      if (cmd === "get_proxy_takeover_status") return Promise.resolve({
        claude: true, codex: true, gemini: false, grokbuild: false, opencode: false, openclaw: false,
      });
      if (cmd === "get_app_mode") return Promise.resolve("proxy");
      if (cmd === "get_usage_summary") return Promise.resolve(D.summary);
      if (cmd === "get_usage_summary_by_app") return Promise.resolve([
        { appType: "claude", summary: D.summary },
      ]);
      if (cmd === "get_usage_trends") return Promise.resolve(D.trends);
      if (cmd === "get_gateway_trace_page" || cmd === "get_gateway_traces") return Promise.resolve({
        traces: [], total: 0, summary: D.routeSummary, retainedSince: D.now - 86400000, members: [], active: [],
      });
      if (cmd === "get_gateway_catalog") return Promise.resolve({ suppliers: [], groups: [], bindings: [] });
      if (cmd === "get_providers") return Promise.resolve({});
      if (cmd === "get_current_provider") return Promise.resolve("default");
      if (cmd === "get_provider_stats" || cmd === "get_model_stats") return Promise.resolve([]);
      if (cmd === "get_request_logs") return Promise.resolve({ data: D.logs, total: D.logs.length, page: 1, pageSize: 20 });
      if (
        cmd === "list_plugins" || cmd === "list_profiles" || cmd === "take_pending_deeplinks" ||
        cmd === "take_startup_attach_failures" || cmd === "check_env_conflicts" ||
        cmd === "get_tool_versions" || cmd === "list_tool_installations" || cmd === "get_mcp_servers"
      ) return Promise.resolve([]);
      return Promise.resolve(null);
    }
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: function () {} };
  try {
    localStorage.setItem("phi-theme", T);
    localStorage.setItem("phi-onboarding-done", "1");
    document.documentElement.classList.remove("dark", "light", "tui");
    if (T === "tui") document.documentElement.classList.add("dark", "tui");
    else if (T === "dark") document.documentElement.classList.add("dark");
    else document.documentElement.classList.add("light");
  } catch (e) {}
})();
</script>`;
}

let currentTheme = "tui";
const srv = http.createServer((req, res) => {
  const urlObj = new URL(req.url || "/", "http://127.0.0.1");
  const u = urlObj.pathname;
  let fp = path.join(DIST, u === "/" ? "index.html" : u);
  if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    fp = path.join(DIST, "index.html");
  }
  const ext = path.extname(fp);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  if (ext === ".html") {
    const html = fs
      .readFileSync(fp, "utf8")
      .replace("<head>", "<head>" + buildShim(currentTheme));
    res.end(html);
  } else {
    res.end(fs.readFileSync(fp));
  }
});

await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const dbgPort = 9346;
const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${dbgPort}`,
    "--disable-gpu-sandbox",
    "--window-size=1280,820",
    "--no-sandbox",
    `--user-data-dir=${TMP}/profile`,
    "about:blank",
  ],
  { stdio: "ignore" },
);

await new Promise((r) => setTimeout(r, 1500));
const targets = await (await fetch(`http://127.0.0.1:${dbgPort}/json`)).json();
const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
const call = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = Math.floor(Math.random() * 1e7);
    const handler = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) {
        ws.removeEventListener("message", handler);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    };
    ws.addEventListener("message", handler);
    ws.send(JSON.stringify({ id, method, params }));
  });

await call("Page.enable");
await call("Runtime.enable");
await call("Emulation.setDeviceMetricsOverride", {
  width: 1280,
  height: 820,
  deviceScaleFactor: 2,
  mobile: false,
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function clickByText(text) {
  const r = await call("Runtime.evaluate", {
    expression: `(() => {
      const els = Array.from(document.querySelectorAll("button, a, [role='tab']"));
      const target = els.find((el) => (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim().includes(${JSON.stringify(text)}));
      if (target) { target.click(); return true; }
      return false;
    })()`,
    returnByValue: true,
  });
  return Boolean(r?.result?.value);
}

async function capture(name) {
  const { data } = await call("Page.captureScreenshot", { format: "png" });
  const pngPath = path.join(TMP, `${name}.png`);
  const webpPath = path.join(OUT, `${name}.webp`);
  fs.writeFileSync(pngPath, Buffer.from(data, "base64"));
  execFileSync("cwebp", ["-q", "86", "-resize", "1600", "0", pngPath, "-o", webpPath], {
    stdio: "ignore",
  });
  const kb = Math.round(fs.statSync(webpPath).size / 1024);
  console.log(`Captured ${name}.webp (${kb} KB)`);
  return pngPath;
}

async function openTheme(theme, navTarget = "Lead") {
  currentTheme = theme;
  await call("Page.navigate", { url: `http://127.0.0.1:${port}/?t=${Date.now()}` });
  await wait(2000);
  await clickByText("开始使用");
  await wait(500);
  const clicked = await clickByText(navTarget);
  console.log(`  [${theme}] click(${navTarget}) -> ${clicked}`);
  await wait(1100);
}

try {
  await openTheme("tui", "Lead");
  const tuiPng = await capture("tui-workbench");

  await openTheme("dark", "Lead");
  const darkPng = await capture("dark-workbench");

  await openTheme("light", "Lead");
  const lightPng = await capture("light-workbench");

  await openTheme("tui", "多端中心");
  await capture("devices-hub");

  await openTheme("dark", "用量");
  await capture("usage-gateway");

  const mp4Path = path.join(OUT, "theme-showcase.mp4");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loop", "1", "-t", "3", "-i", lightPng,
      "-loop", "1", "-t", "3", "-i", darkPng,
      "-loop", "1", "-t", "3.5", "-i", tuiPng,
      "-filter_complex",
      "[0:v]scale=1280:820,format=yuv420p[v0];" +
      "[1:v]scale=1280:820,format=yuv420p[v1];" +
      "[2:v]scale=1280:820,format=yuv420p[v2];" +
      "[v0][v1]xfade=transition=fade:duration=0.14:offset=2.86[v01];" +
      "[v01][v2]xfade=transition=fade:duration=0.14:offset=5.72[out]",
      "-map", "[out]",
      "-movflags", "+faststart",
      "-c:v", "libx264",
      "-crf", "24",
      "-preset", "slow",
      "-pix_fmt", "yuv420p",
      mp4Path,
    ],
    { stdio: "ignore" },
  );
  console.log(`Generated theme-showcase.mp4 (${Math.round(fs.statSync(mp4Path).size / 1024)} KB)`);
} finally {
  ws.close();
  chrome.kill();
  srv.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}
