import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT_SRC = path.join(REPO_ROOT, "scripts", "build-node-runtime.mjs");
const TRIPLE = "x86_64-unknown-linux-gnu";
const DIST = "linux-x64";

test("build-node-runtime uses private mkdtemp dir and ignores pre-existing tmp symlink", () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "phi-bnr-test-"));
  try {
    const fakeRoot = path.join(fixture, "repo");
    const fakeScripts = path.join(fakeRoot, "scripts");
    const fakeBins = path.join(fakeRoot, "src-tauri", "binaries");
    const sharedTmp = path.join(fixture, "tmp");
    const archiveRoot = path.join(fixture, "archive-src");
    const recordFile = path.join(fixture, "seen-dirs.jsonl");

    mkdirSync(fakeScripts, { recursive: true });
    mkdirSync(fakeBins, { recursive: true });
    mkdirSync(sharedTmp, { recursive: true });

    const copiedScript = path.join(fakeScripts, "build-node-runtime.mjs");
    copyFileSync(SCRIPT_SRC, copiedScript);
    const scriptText = readFileSync(copiedScript, "utf8");
    const versionMatch = scriptText.match(/const NODE_VERSION = "([^"]+)"/);
    assert.ok(versionMatch, "NODE_VERSION constant must exist");
    const nodeVersion = versionMatch[1];

    const archiveName = `node-${nodeVersion}-${DIST}.tar.gz`;
    const binDir = path.join(archiveRoot, `node-${nodeVersion}-${DIST}`, "bin");
    mkdirSync(binDir, { recursive: true });
    const fakeBin = path.join(binDir, "node");
    writeFileSync(fakeBin, "fake-node-binary\n");
    chmodSync(fakeBin, 0o755);

    const archivePath = path.join(fixture, archiveName);
    execFileSync("tar", ["-czf", archivePath, "-C", archiveRoot, `node-${nodeVersion}-${DIST}`]);
    const archiveSha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const shasumsText = `${archiveSha}  ${archiveName}\n`;

    const sentinel = path.join(fixture, "sentinel.txt");
    writeFileSync(sentinel, "DO_NOT_MODIFY");
    const symlinkPath = path.join(sharedTmp, `phi-${archiveName}`);
    symlinkSync(sentinel, symlinkPath);

    const preload = path.join(fixture, "mock-fetch.mjs");
    writeFileSync(
      preload,
      `import { appendFileSync, readdirSync, readFileSync } from "node:fs";
const archiveBytes = readFileSync(${JSON.stringify(archivePath)});
const shasums = ${JSON.stringify(shasumsText)};
const tmpDir = ${JSON.stringify(sharedTmp)};
const recordFile = ${JSON.stringify(recordFile)};
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.endsWith("SHASUMS256.txt")) {
    const entries = readdirSync(tmpDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("phi-node-"))
      .map((entry) => entry.name);
    appendFileSync(recordFile, JSON.stringify(entries) + "\\n");
    return new Response(shasums, { status: 200 });
  }
  return new Response(archiveBytes, { status: 200 });
};
`,
    );

    const env = {
      ...process.env,
      TMPDIR: sharedTmp,
      TEMP: sharedTmp,
      TMP: sharedTmp,
      TAURI_ENV_TARGET_TRIPLE: TRIPLE,
      PHI_NODE_REFRESH: "1",
    };

    for (let i = 0; i < 2; i++) {
      const result = spawnSync(
        process.execPath,
        ["--import", preload, copiedScript],
        { cwd: fakeRoot, env, encoding: "utf8" },
      );
      assert.equal(result.status, 0, `run ${i + 1} failed:\n${result.stderr}\n${result.stdout}`);
    }

    assert.equal(readFileSync(sentinel, "utf8"), "DO_NOT_MODIFY", "sentinel file was modified via symlink");
    assert.ok(lstatSync(symlinkPath).isSymbolicLink(), "pre-existing symlink should remain untouched");

    const runs = readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(runs.length, 2);
    assert.equal(runs[0].length, 1, `expected one private temp dir during run 1, got ${JSON.stringify(runs[0])}`);
    assert.equal(runs[1].length, 1, `expected one private temp dir during run 2, got ${JSON.stringify(runs[1])}`);
    assert.notEqual(runs[0][0], runs[1][0], "each run must use a distinct private temp directory");
    assert.equal(existsSync(path.join(sharedTmp, runs[0][0])), false, "private temp dir 1 must be cleaned up");
    assert.equal(existsSync(path.join(sharedTmp, runs[1][0])), false, "private temp dir 2 must be cleaned up");
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
