import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TeamBlueprintCard } from "@/components/bots/TeamBlueprintCard";
import type { TeamBlueprint } from "@/lib/api/autogov";

const sampleBlueprint: TeamBlueprint = {
  id: "bp-1",
  summary: "软件研发与自动化交付团队",
  scenario: "做一个 Rust + React SaaS",
  bots: [
    {
      name: "架构师",
      description: "拆解方案",
      appId: "claude",
      chatModel: "sonnet",
      canEscalateToUser: false,
    },
    {
      name: "工程师",
      description: "实现功能",
      appId: "codex",
      chatModel: null,
      canEscalateToUser: false,
    },
  ],
  groups: [
    {
      name: "研发交付群",
      description: "接力交付",
      mode: "relay",
      maxHops: 3,
      memberNames: ["架构师", "工程师"],
    },
  ],
  policy: {
    autoDigestEnabled: true,
    digestHour: 18,
    digestMinute: 0,
    digestPushMobile: false,
  },
  warnings: ["测试提示"],
};

describe("TeamBlueprintCard (Auto-Governance System)", () => {
  it("allows unchecking, renaming, and toggling digest policy before applying", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <TeamBlueprintCard
        blueprint={sampleBlueprint}
        submitting={false}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText("测试提示")).toBeTruthy();
    expect(screen.getAllByText("仅向 Lead 汇报").length).toBe(2);

    // 改名第一个 Bot，并取消勾选第二个 Bot
    fireEvent.change(screen.getByLabelText("Bot 名称 1"), {
      target: { value: "主架构师" },
    });
    fireEvent.click(screen.getByLabelText("选择创建 工程师"));
    // 关闭定时日报
    fireEvent.click(screen.getByRole("switch"));

    fireEvent.click(screen.getByRole("button", { name: /一键组建（1 Bot · 1 群）/ }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        bots: [expect.objectContaining({ name: "主架构师", appId: "claude" })],
        groups: [
          expect.objectContaining({
            name: "研发交付群",
            memberNames: ["主架构师"],
          }),
        ],
        policy: expect.objectContaining({ autoDigestEnabled: false }),
      }),
    );
  });
});
