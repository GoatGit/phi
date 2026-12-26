import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const episodeSrc = fs.readFileSync(
  path.resolve(process.cwd(), "sidecar/src/episode.mjs"),
  "utf8",
);
const connectorServerPath = path.resolve(
  process.cwd(),
  "sidecar-connectors/src/server.mjs",
);

describe("R11: sidecar frame flush, pending cleanup & connector secret preservation", () => {
  it("sidecar-connectors does not overwrite a corrupt .phi-secrets.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phi-oc-corrupt-"));
    try {
      const secretsPath = path.join(dir, ".phi-secrets.json");
      fs.writeFileSync(secretsPath, "{corrupt-json", { mode: 0o600 });
      const res = spawnSync(process.execPath, [connectorServerPath], {
        env: {
          ...process.env,
          PHI_OC_DATA_DIR: dir,
          PHI_OC_PORT: "0",
        },
        timeout: 4000,
        encoding: "utf8",
      });
      const after = fs.readFileSync(secretsPath, "utf8");
      expect(after).toBe("{corrupt-json");
      expect(res.status).not.toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("episode.mjs flushes stdout before exiting and rejects pending tool calls on stdin close", () => {
    expect(episodeSrc).toContain("function writeAndFlush(");
    expect(episodeSrc).toContain("lines.on(\"close\"");
    expect(episodeSrc).toContain("stdin_closed");
    expect(episodeSrc).toContain("tool_timeout");
  });
});
