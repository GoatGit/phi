import { serve } from "@hono/node-server";
import { createConnectorRuntime } from "@oomol-lab/open-connector";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const dataDir = process.env.PHI_OC_DATA_DIR || path.join(process.env.HOME || ".", ".phi", "open-connector");
const port = Number(process.env.PHI_OC_PORT || "0");
const hostname = "127.0.0.1";

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

// 生成并持久化本地密钥（绝不写进日志或返回给前端明文；仅 ENOENT 时初始化，损坏时不静默覆写）
const secretsPath = path.join(dataDir, ".phi-secrets.json");
let secrets;
try {
  secrets = JSON.parse(fs.readFileSync(secretsPath, "utf8"));
  if (
    !secrets ||
    typeof secrets !== "object" ||
    typeof secrets.encryptionKey !== "string" ||
    !secrets.encryptionKey.trim() ||
    typeof secrets.adminToken !== "string" ||
    !secrets.adminToken.trim() ||
    typeof secrets.runtimeToken !== "string" ||
    !secrets.runtimeToken.trim()
  ) {
    throw new Error("invalid .phi-secrets.json payload");
  }
} catch (err) {
  if (err && err.code === "ENOENT") {
    secrets = {
      encryptionKey: crypto.randomBytes(32).toString("hex"),
      adminToken: crypto.randomBytes(24).toString("hex"),
      runtimeToken: crypto.randomBytes(24).toString("hex"),
    };
    const tmpSecrets = `${secretsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpSecrets, JSON.stringify(secrets), { mode: 0o600 });
    fs.chmodSync(tmpSecrets, 0o600);
    fs.renameSync(tmpSecrets, secretsPath);
  } else {
    process.stderr.write(
      `Refusing to overwrite existing secrets file ${secretsPath}: ${err?.message ?? err}\n`,
    );
    process.exit(1);
  }
}

const envPort = process.env.PHI_OC_PORT;
const requestedPort =
  envPort !== undefined &&
  envPort !== "" &&
  Number.isInteger(port) &&
  port >= 0 &&
  port <= 65535
    ? port
    : 38910;

async function resolvePort(preferred) {
  if (preferred > 0) return preferred;
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, hostname, () => {
      const addr = probe.address();
      const chosen = typeof addr === "object" && addr ? addr.port : 38910;
      probe.close((err) => (err ? reject(err) : resolve(chosen)));
    });
  });
}

const actualPort = await resolvePort(requestedPort);

// 确定真实监听端口后再创建 runtime，避免 publicOrigin 出现 :0
const runtime = await createConnectorRuntime({
  dataDir,
  publicOrigin: `http://${hostname}:${actualPort}`,
  encryptionKey: secrets.encryptionKey,
  adminToken: secrets.adminToken,
  runtimeToken: secrets.runtimeToken,
});

const server = serve(
  {
    fetch: (request) => runtime.fetch(request),
    hostname,
    port: actualPort,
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

server.on("error", (err) => {
  process.stderr.write(`Connector server error: ${err?.message ?? err}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`Connector unhandledRejection: ${err?.message ?? err}\n`);
});

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  const forceExit = setTimeout(() => process.exit(0), 2000);
  forceExit.unref?.();
  try {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  } catch {
    // ignore
  }
  try {
    await runtime.close();
  } catch {
    // ignore
  }
  clearTimeout(forceExit);
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
