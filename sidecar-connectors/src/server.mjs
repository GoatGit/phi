import { serve } from "@hono/node-server";
import { createConnectorRuntime } from "@oomol-lab/open-connector";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dataDir = process.env.PHI_OC_DATA_DIR || path.join(process.env.HOME || ".", ".phi", "open-connector");
const port = Number(process.env.PHI_OC_PORT || "0");
const hostname = "127.0.0.1";

fs.mkdirSync(dataDir, { recursive: true });

// 生成并持久化本地密钥（绝不写进日志或返回给前端明文）
const secretsPath = path.join(dataDir, ".phi-secrets.json");
let secrets;
try {
  secrets = JSON.parse(fs.readFileSync(secretsPath, "utf8"));
} catch {
  secrets = {
    encryptionKey: crypto.randomBytes(32).toString("hex"),
    adminToken: crypto.randomBytes(24).toString("hex"),
    runtimeToken: crypto.randomBytes(24).toString("hex"),
  };
  fs.writeFileSync(secretsPath, JSON.stringify(secrets), { mode: 0o600 });
}

const requestedPort = Number.isFinite(port) && port >= 0 ? port : 0;

// 先占位确定监听端口，再创建 runtime
const runtime = await createConnectorRuntime({
  dataDir,
  publicOrigin: `http://${hostname}:${requestedPort || 38910}`,
  encryptionKey: secrets.encryptionKey,
  adminToken: secrets.adminToken,
  runtimeToken: secrets.runtimeToken,
});

const server = serve(
  {
    fetch: (request) => runtime.fetch(request),
    hostname,
    port: requestedPort || 38910,
  },
  (info) => {
    const line = JSON.stringify({
      type: "ready",
      origin: `http://${hostname}:${info.port}`,
      mcpUrl: `http://${hostname}:${info.port}/mcp`,
      port: info.port,
      dataDir,
    });
    process.stdout.write(`${line}\n`);
  },
);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  try {
    server.close();
  } catch {
    // ignore
  }
  try {
    await runtime.close();
  } catch {
    // ignore
  }
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
