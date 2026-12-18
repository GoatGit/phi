import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { BotMarkdown } from "@/components/bots/BotMarkdown";
import { BotChatPage } from "@/components/bots/BotChatPage";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, type BotMessage, type BotThread } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

const bot: RouterAgent = {
  id: "eng",
  name: "工程师",
  avatar: "avatar-13",
  description: "实现与审阅",
  appId: "codex",
  prompt: "",
  model: "gpt-5",
  arguments: [],
  outcome: "",
  boundary: "",
  askUserWhen: [],
  steps: [],
  constraints: [],
  completion: { result: "", evidence: [] },
  pinned: true,
  defaultWorkspace: null,
};

function renderWithProviders(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <UpdateProvider>
        <TooltipProvider>{ui}</TooltipProvider>
      </UpdateProvider>
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("RSI Polish R03: Pro BotMarkdown（表格/引用/Diff着重/安全链接）与一键引用追问", () => {
  it("渲染表格、引用块、Diff 红绿语义行，并严格拦截 javascript:/data: 恶意协议链接", () => {
    const md = [
      "> 先锁定不变量，再动实现。",
      "",
      "| 方案 | 风险 |",
      "| --- | --- |",
      "| 渐进迁移 | 低 |",
      "| 整库重写 | 高 |",
      "",
      "```diff",
      "@@ -1,2 +1,2 @@",
      "-const oldVal = 1;",
      "+const newVal = 2;",
      "```",
      "",
      "参考 [官方文档](https://example.com/docs) 以及 [恶意链接](javascript:alert(1)) 和 [数据链](data:text/html,boom)。",
    ].join("\n");

    const { container } = render(<BotMarkdown content={md} />);

    // 1. 引用块
    expect(container.querySelector("blockquote")?.textContent).toContain(
      "先锁定不变量",
    );

    // 2. 语义表格
    const table = container.querySelector("table");
    expect(table).toBeTruthy();
    expect(table?.querySelectorAll("th").length).toBe(2);
    expect(table?.querySelectorAll("tbody tr").length).toBe(2);

    // 3. Diff 语义着色
    expect(screen.getByText("+const newVal = 2;").className).toContain(
      "text-success-text",
    );
    expect(screen.getByText("-const oldVal = 1;").className).toContain(
      "text-danger-text",
    );

    // 4. 安全链接放行 https，严格阻断 javascript:/data:
    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://example.com/docs");
    expect(links[0].getAttribute("rel")).toContain("noopener");
    expect(screen.getByText("恶意链接")).toBeTruthy();
  });

  it("BotChatPage 回复动作条支持一键「引用追问」，将摘要带入输入框", async () => {
    const thread: BotThread = {
      id: "thr-quote",
      targetKind: "bot",
      targetId: "eng",
      title: "引用测试",
      workspaceRoot: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const msg: BotMessage = {
      id: "msg-q1",
      threadId: thread.id,
      senderKind: "bot",
      senderBotId: "eng",
      senderName: "工程师",
      content: "建议先把连接池拆分为读池和写池，避免长事务阻塞健康检查。",
      attachments: [],
      status: "done",
      hopIndex: 0,
      durationMs: 320,
      createdAt: 2,
    };

    vi.spyOn(botsApi, "listThreads").mockResolvedValue([thread]);
    vi.spyOn(botsApi, "listMessages").mockResolvedValue([msg]);

    renderWithProviders(
      <BotChatPage
        targetKind="bot"
        bot={bot}
        group={null}
        allBots={[bot]}
        workspaces={[]}
        onEditBot={vi.fn()}
        onEditGroup={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/连接池拆分/)).toBeTruthy();
    });

    const quoteBtn = screen.getByRole("button", { name: /引用追问/ });
    await userEvent.click(quoteBtn);

    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(composer.value).toContain("> 建议先把连接池拆分为读池和写池");
  });
});
