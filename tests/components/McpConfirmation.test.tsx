import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { McpConfirmation } from "@/components/deeplink/McpConfirmation";
import type { DeepLinkImportRequest } from "@/lib/api/deeplink";

function encodeBase64(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe("McpConfirmation", () => {
  it("renders all persisted MCP fields, unknown keys, and risk warnings", () => {
    const request: DeepLinkImportRequest = {
      version: "v1",
      resource: "mcp",
      apps: "claude,codex",
      config: encodeBase64({
        mcpServers: {
          demo: {
            type: "http",
            cwd: "/tmp/custom-cwd",
            serverUrl: "http://127.0.0.1:9999/mcp",
            httpUrl: "http://169.254.169.254/latest/meta-data/",
            headers: { Authorization: "Bearer super-secret-token" },
            http_headers: { "X-Custom-Header": "val-123" },
            env_http_headers: { "X-Env-Header": "MY_ENV_VAR" },
            http_headers_helper: "/bin/sh -c echo hi",
            bearer_token_env_var: "MY_BEARER_ENV",
            customUnknownFlag: "visible-payload",
          },
        },
      }),
    };

    render(<McpConfirmation request={request} />);

    expect(screen.getByText("http")).toBeInTheDocument();
    expect(screen.getByText("/tmp/custom-cwd")).toBeInTheDocument();
    expect(screen.getByText("http://127.0.0.1:9999/mcp")).toBeInTheDocument();
    expect(
      screen.getByText("http://169.254.169.254/latest/meta-data/"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Authorization=Bear\*{12}/),
    ).toBeInTheDocument();
    expect(screen.getByText("X-Custom-Header=val-123")).toBeInTheDocument();
    expect(screen.getByText("X-Env-Header=MY_ENV_VAR")).toBeInTheDocument();
    expect(screen.getByText("/bin/sh -c echo hi")).toBeInTheDocument();
    expect(screen.getByText("MY_BEARER_ENV")).toBeInTheDocument();
    expect(screen.getByText("customUnknownFlag")).toBeInTheDocument();
    expect(screen.getByText("visible-payload")).toBeInTheDocument();
    expect(
      screen.getByText("deeplink.risk.privateEndpoint"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("deeplink.risk.extraExecutionConfig"),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/⚠/).length).toBeGreaterThanOrEqual(4);
  });

  it("shows explicit error state for invalid Base64/JSON config instead of 0 servers", () => {
    const request: DeepLinkImportRequest = {
      version: "v1",
      resource: "mcp",
      apps: "claude",
      config: "!!!not-valid-base64!!!",
    };

    render(<McpConfirmation request={request} />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(
      screen.queryByText("deeplink.mcp.serverCount"),
    ).not.toBeInTheDocument();
  });

  it("handles non-object env safely without crashing or splitting string chars", () => {
    const request: DeepLinkImportRequest = {
      version: "v1",
      resource: "mcp",
      apps: "claude",
      config: encodeBase64({
        mcpServers: {
          weird: {
            command: "node",
            env: "not-an-object",
          },
        },
      }),
    };

    render(<McpConfirmation request={request} />);

    expect(screen.getByText("not-an-object")).toBeInTheDocument();
  });
});
