// 构建内嵌 OpenConnector sidecar 依赖检查与产物校验。
// 直接复用 PHI 内置的 phi-node (v24) 运行 sidecar-connectors/src/server.mjs，
// 避免在用户机器上要求安装 Docker 或手动运行外部服务。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sidecarDir = path.join(root, "sidecar-connectors");
const entry = path.join(sidecarDir, "src", "server.mjs");
const pkgDir = path.join(sidecarDir, "node_modules", "@oomol-lab", "open-connector");

if (!fs.existsSync(entry)) {
  console.error(`missing open-connector sidecar entry: ${entry}`);
  process.exit(1);
}

if (!fs.existsSync(pkgDir)) {
  console.error(
    `missing @oomol-lab/open-connector in sidecar-connectors/node_modules. Run:\n  cd sidecar-connectors && npm install`,
  );
  process.exit(1);
}

console.log(`open-connector sidecar ready: ${path.relative(root, entry)}`);

for (const file of ["src/design-browser.mjs", "node_modules/playwright-core/index.mjs"]) {
  if (!fs.existsSync(path.join(sidecarDir, file))) {
    console.error(`Missing browser dependency ${file}. Run npm ci --prefix sidecar-connectors --ignore-scripts`);
    process.exit(1);
  }
}
