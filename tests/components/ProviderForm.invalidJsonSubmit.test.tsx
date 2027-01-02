import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderForm } from "@/components/providers/forms/ProviderForm";
import { server } from "../msw/server";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/components/JsonEditor", () => ({
  default: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (value: string) => void;
  }) => (
    <textarea
      data-testid="json-editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

vi.mock("@/components/providers/forms/CodexOAuthSection", () => ({
  CodexOAuthSection: () => <div data-testid="codex-oauth-section" />,
}));

vi.mock("@/components/providers/forms/hooks", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/providers/forms/hooks")>();
  return {
    ...actual,
    useCopilotAuth: () => ({
      isAuthenticated: false,
      isStatusSuccess: true,
      isStatusError: false,
      accounts: [],
    }),
    useCodexOauth: () => ({
      isAuthenticated: false,
      isStatusSuccess: true,
      isStatusError: false,
      defaultAccountId: null,
      accounts: [],
    }),
    useXaiOauth: () => ({ isAuthenticated: false, accounts: [] }),
  };
});

beforeEach(() => {
  server.use(
    http.post(
      "http://tauri.local/get_provider_editor_view",
      async ({ request }) => {
        const { settingsConfig = {} } = (await request.json()) as {
          settingsConfig?: Record<string, unknown>;
        };
        return HttpResponse.json({ settings: settingsConfig, inactive: [] });
      },
    ),
  );
});

describe("ProviderForm blocks invalid JSON instead of falling back to stale settingsConfig", () => {
  it("blocks Codex submit when codexAuth JSON is empty or invalid", async () => {
    const onSubmit = vi.fn();
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ProviderForm
          appId="codex"
          submitLabel="Save"
          initialData={{
            name: "Codex Test",
            category: "custom",
            settingsConfig: {
              auth: { OPENAI_API_KEY: "sk-old" },
              config:
                'model_provider = "custom"\nmodel = "old-model"\n\n[model_providers.custom]\nbase_url = "https://example.com/v1"\nwire_api = "responses"\n',
            },
          }}
          onSubmit={onSubmit}
          onCancel={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const editors = await screen.findAllByTestId("json-editor");
    const authEditor = editors.find((el) =>
      (el as HTMLTextAreaElement).value.includes("sk-old"),
    );
    expect(authEditor).toBeTruthy();

    fireEvent.change(authEditor!, { target: { value: "{bad-json" } });
    fireEvent.submit(authEditor!.closest("form")!);

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).toBeInTheDocument();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("blocks Gemini submit when geminiConfig JSON is invalid", async () => {
    const onSubmit = vi.fn();
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ProviderForm
          appId="gemini"
          submitLabel="Save"
          initialData={{
            name: "Gemini Test",
            category: "custom",
            settingsConfig: {
              env: {
                GEMINI_API_KEY: "gk-old",
                GOOGLE_GEMINI_BASE_URL: "https://example.com",
              },
              config: {
                security: { auth: { selectedType: "gemini-api-key" } },
              },
            },
          }}
          onSubmit={onSubmit}
          onCancel={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const editors = await screen.findAllByTestId("json-editor");
    const configEditor = editors.find((el) =>
      (el as HTMLTextAreaElement).value.includes("gemini-api-key"),
    );
    expect(configEditor).toBeTruthy();

    fireEvent.change(configEditor!, { target: { value: "{bad-json" } });
    fireEvent.submit(configEditor!.closest("form")!);

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).toBeInTheDocument();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
