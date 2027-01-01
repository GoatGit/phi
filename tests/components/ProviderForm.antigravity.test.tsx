/**
 * Antigravity CLI（`agy`）的表单口径：它只读 3 个环境变量，没有 settings.json。
 * 锁定两条不变式：落盘只写 `env`（不带 `config`），并且界面不给配置文件的编辑器。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderForm } from "@/components/providers/forms/ProviderForm";
import { createTestQueryClient } from "../utils/testQueryClient";

const modeState = vi.hoisted(() => ({
  mode: "direct" as "direct" | "proxy" | "aggregate",
  directProviderId: null as string | null,
}));

vi.mock("@/lib/query/proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/query/proxy")>();
  return {
    ...actual,
    useAppMode: () => ({
      data: {
        mode: modeState.mode,
        attached: false,
        routeProviderId: null,
        directProviderId: modeState.directProviderId,
      },
    }),
  };
});

vi.mock("@/components/JsonEditor", () => ({
  default: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (value: string) => void;
  }) => (
    <textarea
      data-testid="env-editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

vi.mock("@/components/providers/forms/hooks", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/providers/forms/hooks")>();
  const signedOut = {
    isAuthenticated: false,
    isStatusSuccess: true,
    isStatusError: false,
    accounts: [],
  };
  return {
    ...actual,
    useCopilotAuth: () => signedOut,
    useCodexOauth: () => signedOut,
    useXaiOauth: () => signedOut,
  };
});

const ENV = [
  "GOOGLE_GEMINI_BASE_URL=https://agy.example",
  "GEMINI_API_KEY=sk-test",
  "GEMINI_MODEL=gemini-3.6-flash",
].join("\n");

function renderAntigravity() {
  const onSubmit = vi.fn();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ProviderForm
        appId="antigravity"
        submitLabel="save-provider"
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return { onSubmit };
}

describe("Antigravity CLI provider form", () => {
  beforeEach(() => {
    modeState.mode = "direct";
    modeState.directProviderId = null;
  });

  it("只写 env：落盘没有 config，界面上也没有 settings.json 编辑器", async () => {
    const { onSubmit } = renderAntigravity();

    fireEvent.change(await screen.findByLabelText(/provider\.name/), {
      target: { value: "Antigravity Relay" },
    });
    fireEvent.change(await screen.findByTestId("env-editor"), {
      target: { value: ENV },
    });

    // 只有 env 一个编辑器；settings.json 那段不该出现在 agy 的表单里
    expect(screen.getAllByTestId("env-editor")).toHaveLength(1);
    expect(screen.queryByText(/settings\.json/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "save-provider" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const values = onSubmit.mock.calls[0][0] as { settingsConfig: string };
    const saved = JSON.parse(values.settingsConfig) as Record<string, unknown>;
    expect(saved).not.toHaveProperty("config");
    expect(saved.env).toEqual({
      GOOGLE_GEMINI_BASE_URL: "https://agy.example",
      GEMINI_API_KEY: "sk-test",
      GEMINI_MODEL: "gemini-3.6-flash",
    });
  });

  it("读回来的旧配置也照同样规则写回", async () => {
    const { onSubmit } = renderAntigravity();
    fireEvent.change(await screen.findByTestId("env-editor"), {
      target: { value: ENV },
    });
    fireEvent.change(screen.getByLabelText(/provider\.name/), {
      target: { value: "Edited" },
    });
    fireEvent.click(screen.getByRole("button", { name: "save-provider" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const saved = JSON.parse(
      (onSubmit.mock.calls[0][0] as { settingsConfig: string }).settingsConfig,
    ) as Record<string, unknown>;
    expect(saved.env).toBeDefined();
    expect(saved).not.toHaveProperty("config");
  });
});
