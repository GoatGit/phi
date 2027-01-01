import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const ROOT = process.cwd();
const episodeSrc = fs.readFileSync(path.join(ROOT, "sidecar/src/episode.mjs"), "utf8");

// Cut 1: episode.mjs must send Accept: application/json, text/event-stream and handle SSE + HTTP errors
assert.match(
  episodeSrc,
  /text\/event-stream/,
  "loadMcpTools must advertise Accept: application/json, text/event-stream for Streamable HTTP MCP servers",
);
assert.match(
  episodeSrc,
  /!execResp\.ok/,
  "tools/call must explicitly check !execResp.ok instead of swallowing HTTP error responses as {}",
);
assert.match(
  episodeSrc,
  /isError/,
  "tools/call must inspect result.isError and surface tool errors clearly",
);

// Cut 2: SidecarEpisode::with_factory must initialize mcp_servers field (fixes E0063 in cargo test)
const sidecarRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/super_agent/sidecar.rs"), "utf8");
const factoryIdx = sidecarRs.indexOf("pub(crate) fn with_factory");
assert.ok(factoryIdx !== -1, "SidecarEpisode::with_factory not found");
const factoryBlock = sidecarRs.slice(factoryIdx, factoryIdx + 500);
assert.match(
  factoryBlock,
  /mcp_servers\s*:\s*Vec::new\(\)/,
  "SidecarEpisode::with_factory is missing mcp_servers: Vec::new() (breaks cargo test with E0063)",
);

// Cut 3: connector_pool_connected must be removable so deleted connectors do not resurrect
const connectorsRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/connectors.rs"), "utf8");
assert.match(
  connectorsRs,
  /fn remove_pool_connected_service/,
  "connectors.rs must provide remove_pool_connected_service so deleted pool connectors do not resurrect",
);

// Cut 4: api_key / custom_credential connect must register MCP server via McpService::upsert_server
const credIdx = connectorsRs.indexOf("pub async fn openconnector_connect_credential");
assert.ok(credIdx !== -1, "openconnector_connect_credential not found");
const credBlock = connectorsRs.slice(credIdx, credIdx + 3500);
assert.match(
  credBlock,
  /upsert_server/,
  "openconnector_connect_credential must register the connected service as an MCP server for bots",
);

// Cut 5: EmbeddedConnectorCatalog must guard loadCatalog against stale out-of-order responses
const catalogTsx = fs.readFileSync(
  path.join(ROOT, "src/components/connectors/EmbeddedConnectorCatalog.tsx"),
  "utf8",
);
assert.match(
  catalogTsx,
  /requestSeqRef|loadSeqRef|seqRef/,
  "EmbeddedConnectorCatalog must guard loadCatalog against stale out-of-order responses",
);

// Verify ConnectorsPanel accepts live count callback from EmbeddedConnectorCatalog
const panelTsx = fs.readFileSync(
  path.join(ROOT, "src/components/connectors/ConnectorsPanel.tsx"),
  "utf8",
);
assert.match(
  panelTsx,
  /onConnectedCountChange/,
  "ConnectorsPanel must sync header connectedCount from EmbeddedConnectorCatalog",
);

console.log("ALL_R1_CONNECTOR_CUTS_PASSED");
