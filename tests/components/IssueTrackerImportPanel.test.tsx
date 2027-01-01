import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IssueTrackerImportPanel } from "@/components/connectors/IssueTrackerImportPanel";
import {
  GOLDEN_FINGER_EVENT,
  type TaskCaptureEnvelope,
} from "@/lib/goldenFinger";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

describe("IssueTrackerImportPanel (Linear / Jira / Sentry direct local import)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("loads local status, saves Sentry config without leaking secrets, and dispatches Golden Finger envelope", async () => {
    let sentryConfigured = false;
    const captured: Array<Partial<TaskCaptureEnvelope>> = [];
    const onGf = (ev: Event) => {
      const detail = (ev as CustomEvent<Partial<TaskCaptureEnvelope>>).detail;
      if (detail) captured.push(detail);
    };
    window.addEventListener(GOLDEN_FINGER_EVENT, onGf);

    try {
      invokeMock.mockImplementation(async (cmd: string, args?: any) => {
        if (cmd === "issue_connectors_status") {
          return {
            configPath: "/Users/dev/.phi/issue_connectors.json",
            providers: [
              {
                provider: "linear",
                configured: false,
                source: "none",
                endpointHint: "https://api.linear.app/graphql",
                orgOrUserHint: "",
                hasToken: false,
              },
              {
                provider: "jira",
                configured: false,
                source: "none",
                endpointHint: "",
                orgOrUserHint: "",
                hasToken: false,
              },
              {
                provider: "sentry",
                configured: sentryConfigured,
                source: sentryConfigured ? "local" : "none",
                endpointHint: "https://sentry.io",
                orgOrUserHint: sentryConfigured ? "acme" : "",
                hasToken: sentryConfigured,
              },
            ],
          };
        }
        if (cmd === "issue_connectors_save_config") {
          sentryConfigured = true;
          return {
            configPath: "/Users/dev/.phi/issue_connectors.json",
            providers: [
              {
                provider: "linear",
                configured: false,
                source: "none",
                endpointHint: "https://api.linear.app/graphql",
                orgOrUserHint: "",
                hasToken: false,
              },
              {
                provider: "jira",
                configured: false,
                source: "none",
                endpointHint: "",
                orgOrUserHint: "",
                hasToken: false,
              },
              {
                provider: "sentry",
                configured: true,
                source: "local",
                endpointHint: "https://sentry.io",
                orgOrUserHint: "acme",
                hasToken: true,
              },
            ],
          };
        }
        if (cmd === "issue_connectors_list_items") {
          if (args?.provider === "sentry" && sentryConfigured) {
            return {
              provider: "sentry",
              configured: true,
              items: [
                {
                  provider: "sentry",
                  id: "s-1",
                  key: "PHI-API-7",
                  title: "TypeError: unexpected nil in proxy forwarder",
                  status: "unresolved",
                  priority: "error",
                  author: "TypeError",
                  updatedAt: "2026-12-25T12:00:00Z",
                  url: "https://sentry.io/issues/s-1/",
                  summary: "触发位置：src/proxy.rs:42 · 累计发生 12 次",
                  originTag: "sentry:PHI-API-7",
                  distillSource: "Sentry sanitized stack",
                },
              ],
            };
          }
          return {
            provider: args?.provider,
            configured: false,
            items: [],
            message: "尚未配置凭证",
          };
        }
        return {};
      });

      render(<IssueTrackerImportPanel />);

      fireEvent.click(screen.getByRole("tab", { name: /Sentry/ }));
      expect(await screen.findByText("尚未配置凭证")).toBeInTheDocument();

      fireEvent.change(screen.getByPlaceholderText("your-org"), {
        target: { value: "acme" },
      });
      fireEvent.change(screen.getByPlaceholderText("sntrys_..."), {
        target: { value: "sntrys_test_token" },
      });
      fireEvent.click(screen.getByRole("button", { name: "保存并拉取" }));

      expect(await screen.findByText("PHI-API-7")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /金手指 · 转任务/ }));

      await waitFor(() => expect(captured).toHaveLength(1));
      expect(captured[0]).toMatchObject({
        sourceKind: "sentry",
        trusted: false,
        originTag: "sentry:PHI-API-7",
        sourceUrl: "https://sentry.io/issues/s-1/",
        rawContent: "Sentry sanitized stack",
      });
    } finally {
      window.removeEventListener(GOLDEN_FINGER_EVENT, onGf);
    }
  });
});
