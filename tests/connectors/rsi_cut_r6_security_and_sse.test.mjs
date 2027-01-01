import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const ROOT = process.cwd();

// Security Cut 1: openconnector_connect_credential must NEVER persist plaintext runtime_token in SQLite or CLI MCP configs
const connectorsRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/connectors.rs"), "utf8");
const credIdx = connectorsRs.indexOf("pub async fn openconnector_connect_credential");
assert.ok(credIdx !== -1, "openconnector_connect_credential not found");
const credBlock = connectorsRs.slice(credIdx, credIdx + 4000);
assert.doesNotMatch(
  credBlock,
  /"Authorization":\s*format!\("Bearer \{\}",\s*secrets\.runtime_token\)/,
  "openconnector_connect_credential must NOT persist plaintext runtime_token inside McpServer headers",
);
assert.match(
  connectorsRs,
  /pub\(crate\) fn embedded_runtime_token\(\)/,
  "connectors.rs must expose embedded_runtime_token() for in-memory injection only",
);

// Consistency Cut 2: McpService::delete_server must check tags.iter().any(|t| t == "pool") before clearing pool state
const mcpServiceRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/services/mcp.rs"), "utf8");
assert.match(
  mcpServiceRs,
  /tags\.iter\(\)\.any\(\|t\|\s*t\s*==\s*"pool"\)/,
  "McpService::delete_server must only clear connector_pool_connected for pool-tagged servers",
);

// Behavioral SSE Cut 3: execute the actual multi-line SSE JSON-RPC frame parser contract from episode.mjs
const episodeSrc = fs.readFileSync(path.join(ROOT, "sidecar/src/episode.mjs"), "utf8");
const fnStart = episodeSrc.indexOf("async function parseMcpHttpResponse(");
const fnEnd = episodeSrc.indexOf("\n/**", fnStart + 10);
assert.ok(fnStart !== -1 && fnEnd > fnStart, "parseMcpHttpResponse not found");
const fnBody = episodeSrc.slice(fnStart, fnEnd);
const parseMcpHttpResponse = new Function(`${fnBody}; return parseMcpHttpResponse;`)();

const sseBody = [
  'event: message',
  'data: {"jsonrpc":"2.0","id":1,',
  'data: "result":{"tools":[{"name":"GMAIL_FETCH_EMAILS"}]}}',
  '',
  'event: notification',
  'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":100}}',
  '',
].join("\n");

const mockResp = {
  headers: { get: (k) => (k.toLowerCase() === "content-type" ? "text/event-stream" : null) },
  text: async () => sseBody,
};
const parsed = await parseMcpHttpResponse(mockResp);
assert.equal(
  parsed?.result?.tools?.[0]?.name,
  "GMAIL_FETCH_EMAILS",
  "parseMcpHttpResponse must concatenate multi-line SSE data blocks and prefer JSON-RPC result/error over trailing notifications",
);

console.log("ALL_R6_SECURITY_AND_SSE_CUTS_PASSED");
