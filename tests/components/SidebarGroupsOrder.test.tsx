import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import zh from "@/i18n/locales/zh.json";
import { Sidebar } from "@/components/shell/Sidebar";
import { UpdateProvider } from "@/contexts/UpdateContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LEAD_BOT_ID, type BotGroup } from "@/lib/api/bots";
import type { RouterAgent } from "@/lib/api/superAgent";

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
});

const makeBot = (id: string, name: string): RouterAgent => ({
  id,
  name,
  appId: "claude",
  avatar: "avatar-01",
  description: "",
  prompt: "",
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
});

const leadBot = makeBot(LEAD_BOT_ID, "Lead");
const pmBot = makeBot("pm", "产品经理");
const devBot = makeBot("dev", "工程师");

const sampleGroup: BotGroup = {
  id: "grp-review",
  name: "方案评审群",
  description: "",
  avatar: "",
  mode: "mention",
  memberBotIds: [LEAD_BOT_ID, "pm", "dev"],
  leadBotId: LEAD_BOT_ID,
  maxHops: 2,
  defaultWorkspace: null,
  pinned: true,
  createdAt: 1,
  updatedAt: 1,
};

function getGroupButtons() {
  const container = screen.getByRole("group", { name: "群组与 Bots" });
  return Array.from(container.querySelectorAll("button")).filter(
    (b) => !b.getAttribute("aria-label")?.includes("更多操作"),
  );
}

describe("Sidebar Groups & Bots ordering and default collapse", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("places groups first, keeps Lead directly below groups, and collapses other bots by default", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <Sidebar
        view="routingOverview"
        workspaces={[]}
        activeWorkspaceRoot={null}
        onSelectWorkspace={vi.fn()}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
        bots={[pmBot, leadBot, devBot]}
        botGroups={[sampleGroup]}
      />,
    );

    const collapsedButtons = getGroupButtons();
    expect(collapsedButtons[0]?.textContent).toContain("方案评审群");
    expect(collapsedButtons[1]?.textContent).toContain("Lead");
    expect(collapsedButtons[2]?.textContent).toContain("展开 Bots（2 个）");
    expect(screen.queryByText("产品经理")).toBeNull();
    expect(screen.queryByText("工程师")).toBeNull();

    await user.click(collapsedButtons[2]);
    expect(window.localStorage.getItem("phi.sidebar.botsExpanded")).toBe("1");
    expect(screen.getByText("产品经理")).toBeTruthy();
    expect(screen.getByText("工程师")).toBeTruthy();
    expect(screen.getByRole("button", { name: "收起 Bots" })).toBeTruthy();
  });

  it("keeps the currently selected or active-attention bot visible while collapsed", () => {
    renderWithProviders(
      <Sidebar
        view="bot:pm"
        workspaces={[]}
        activeWorkspaceRoot={null}
        onSelectWorkspace={vi.fn()}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
        bots={[leadBot, pmBot, devBot]}
        botGroups={[sampleGroup]}
        liveBotStates={{ "bot:dev": "running" }}
      />,
    );

    expect(screen.getByText("方案评审群")).toBeTruthy();
    expect(screen.getByText("Lead")).toBeTruthy();
    expect(screen.getByText("产品经理")).toBeTruthy();
    expect(screen.getByText("工程师")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /展开 Bots/ })).toBeNull();
  });

  it("auto-expands regular bots when there are no groups yet", () => {
    renderWithProviders(
      <Sidebar
        view="routingOverview"
        workspaces={[]}
        activeWorkspaceRoot={null}
        onSelectWorkspace={vi.fn()}
        onAddWorkspace={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onSelectPage={vi.fn()}
        bots={[leadBot, pmBot, devBot]}
        botGroups={[]}
      />,
    );

    expect(screen.getByText("Lead")).toBeTruthy();
    expect(screen.getByText("产品经理")).toBeTruthy();
    expect(screen.getByText("工程师")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /展开 Bots/ })).toBeNull();
  });
});
