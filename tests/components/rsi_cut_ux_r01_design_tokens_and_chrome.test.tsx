import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { Sidebar } from "@/components/shell/Sidebar";
import { BotEditorDialog } from "@/components/bots/BotEditorDialog";
import { GroupEditorDialog } from "@/components/bots/GroupEditorDialog";
import { BotMemoryDialog } from "@/components/bots/BotMemoryDialog";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { botsApi, LEAD_BOT_ID } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

vi.mock("@/hooks/useSidebarStatus", () => ({
  useSidebarStatus: () => ({
    todayCost: 0,
    serviceRunning: true,
    appStatus: () => ({ mode: "direct", mapping: false, alert: false }),
  }),
}));

vi.mock("@/hooks/usePluginCatalog", () => ({
  usePluginCenterEntries: () => [],
}));

beforeAll(() => {
  i18n.addResourceBundle("zh", "translation", zh, true, true);
});

const leadBot: RouterAgent = {
  id: LEAD_BOT_ID,
  name: "Lead",
  avatar: "avatar-05",
  description: "默认群主",
  appId: "claude",
  prompt: "统筹协作",
  model: "",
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

function collectTsxFiles(dirs: string[]): string[] {
  const out: string[] = [];
  for (const target of dirs) {
    const stat = fs.statSync(target);
    if (stat.isFile()) {
      out.push(target);
    } else {
      for (const entry of fs.readdirSync(target)) {
        const full = path.join(target, entry);
        if (fs.statSync(full).isDirectory()) {
          out.push(...collectTsxFiles([full]));
        } else if (full.endsWith(".tsx") || full.endsWith(".ts")) {
          out.push(full);
        }
      }
    }
  }
  return out;
}

describe("RSI UX R01: 设计系统止血（杜绝静默丢弃样式）与侧栏/弹窗精致对齐", () => {
  it("P0-5: Bots/Workspace/Sidebar 不得使用会被 Tailwind 静默丢弃的 var() 透明度修饰符或未定义幽灵 token", () => {
    const root = process.cwd();
    const tailwindCfg = fs.readFileSync(
      path.join(root, "tailwind.config.cjs"),
      "utf8",
    );
    expect(tailwindCfg).toContain("card:");
    expect(tailwindCfg).toContain("v7-xs");
    expect(tailwindCfg).toContain("heading-sm");

    const files = collectTsxFiles([
      path.join(root, "src/components/bots"),
      path.join(root, "src/components/workspace"),
      path.join(root, "src/components/shell/Sidebar.tsx"),
    ]);

    const varAlphaRe =
      /(?:bg|border|ring|text)-(?:subtle|selected|surface|app|sidebar|action|danger|warning|success|fg-1|fg-2|fg-3|border-strong)\/\d+/g;
    const ghostRe = /\bbg-danger-bg\b/g;

    const violations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(root, file);
      for (const match of content.matchAll(varAlphaRe)) {
        violations.push(`${rel}: ${match[0]}`);
      }
      for (const match of content.matchAll(ghostRe)) {
        violations.push(`${rel}: ${match[0]}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("P2-2 & 侧栏去重: 有工作区时仅保留 1 个添加入口，且 Bot/群组更多菜单按钮打开时不隐身", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <UpdateProvider>
          <TooltipProvider>
            <Sidebar
              view="bot:lead"
              bots={[leadBot]}
              botGroups={[
                {
                  id: "grp-1",
                  name: "评审群",
                  avatar: "",
                  description: "",
                  memberBotIds: [LEAD_BOT_ID],
                  leadBotId: LEAD_BOT_ID,
                  mode: "mention",
                  maxHops: 3,
                  pinned: false,
                  defaultWorkspace: null,
                  createdAt: 1,
                  updatedAt: 1,
                },
              ]}
              onEditBot={vi.fn()}
              onEditGroup={vi.fn()}
              workspaces={[
                {
                  root: "/Users/dev/phi",
                  name: "phi",
                  projectName: "PHI",
                  statuses: ["Todo"],
                  defaultStatus: "Todo",
                  taskPrefix: "PHI",
                  valid: true,
                  error: null,
                  isGitRepo: true,
                },
              ]}
              activeWorkspaceRoot="/Users/dev/phi"
              onSelectWorkspace={vi.fn()}
              onAddWorkspace={vi.fn()}
              onRemoveWorkspace={vi.fn()}
              onSelectPage={vi.fn()}
            />
          </TooltipProvider>
        </UpdateProvider>
      </QueryClientProvider>,
    );

    // 侧栏已有工作区时不再重复堆放底部虚线「添加工作区」按钮
    const addButtons = screen.getAllByRole("button", {
      name: zh.nav.addWorkspace,
    });
    expect(addButtons).toHaveLength(1);

    // Bot 与群组行的 ⋯ 触发器必须带 data-[state=open]:opacity-100 防止打开后消失
    const botMore = screen.getByRole("button", {
      name: zh.bots.moreActions.replace("{{name}}", "Lead"),
    });
    const groupMore = screen.getByRole("button", {
      name: zh.bots.moreActions.replace("{{name}}", "评审群"),
    });
    expect(botMore.className).toContain("data-[state=open]:opacity-100");
    expect(groupMore.className).toContain("data-[state=open]:opacity-100");
  });

  it("P2-3: BotEditorDialog / GroupEditorDialog / BotMemoryDialog 头部与底部无双倍横向缩进错位", () => {
    vi.spyOn(botsApi, "engineCatalog").mockResolvedValue([]);
    vi.spyOn(botsApi, "getMemory").mockResolvedValue({
      botId: LEAD_BOT_ID,
      workspaceRoot: null,
      globalDir: "/home/.phi/bots/lead",
      workspaceDir: null,
      globalPersona: "",
      globalMemory: "",
      workspacePersona: "",
      workspaceMemory: "",
      injectLimit: 4000,
    });

    const { unmount: u1 } = render(
      <BotEditorDialog
        open
        initialBot={leadBot}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (b) => b)}
      />,
    );
    const botTitle = screen.getByRole("heading", {
      name: new RegExp(zh.bots.editor.editTitle),
    });
    expect(botTitle.parentElement?.className).toContain("px-6");
    u1();

    const { unmount: u2 } = render(
      <GroupEditorDialog
        open
        initialGroup={null}
        bots={[leadBot]}
        onOpenChange={vi.fn()}
        onSave={vi.fn(async (g) => g)}
      />,
    );
    const grpTitle = screen.getByRole("heading", {
      name: zh.bots.groupEditor.newTitle,
    });
    expect(grpTitle.parentElement?.className).toContain("px-6");
    u2();

    const { unmount: u3 } = render(
      <BotMemoryDialog
        open
        botId={LEAD_BOT_ID}
        botName="Lead"
        workspaceRoot={null}
        onOpenChange={vi.fn()}
      />,
    );
    const memTitle = screen.getByRole("heading", {
      name: /双层记忆/,
    });
    expect(memTitle.parentElement?.className).toContain("px-6");
    u3();
  });
});
