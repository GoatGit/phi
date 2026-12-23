import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { DistillTaskCard } from "@/components/bots/DistillTaskCard";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}));

describe("v2.0.3 Super RSI audit regressions", () => {
  it("F-049: DistillTaskCard updates assigneeBotId when defaultAssigneeBotId changes", () => {
    const onConfirm = vi.fn();
    const draft = {
      title: "修复竞态问题",
      goal: "补齐切换保护",
      scope: "src/",
      nonGoals: "",
      acceptance: ["通过单测"],
      openQuestions: [],
      usedLlm: false,
    };

    const { rerender } = render(
      <DistillTaskCard
        draft={draft}
        distilling={false}
        submitting={false}
        availableBots={[
          { id: "bot-a", name: "架构师" },
          { id: "bot-b", name: "测试员" },
        ]}
        defaultAssigneeBotId="bot-a"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    rerender(
      <DistillTaskCard
        draft={{ ...draft, title: "第二个草稿" }}
        distilling={false}
        submitting={false}
        availableBots={[
          { id: "bot-a", name: "架构师" },
          { id: "bot-b", name: "测试员" },
        ]}
        defaultAssigneeBotId="bot-b"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /创建并执行/ }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]?.[0]?.assigneeBotId).toBe("bot-b");
  });

  it("F-049/F-040: DistillTaskCard unlocks execution after answering openQuestions", () => {
    const onConfirm = vi.fn();
    render(
      <DistillTaskCard
        draft={{
          title: "统一收件箱",
          goal: "聚合远端节点",
          scope: "",
          nonGoals: "",
          acceptance: [],
          openQuestions: ["是否包含离线节点？"],
          usedLlm: true,
        }}
        distilling={false}
        submitting={false}
        availableBots={[{ id: "bot-a", name: "架构师" }]}
        defaultAssigneeBotId="bot-a"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    expect(
      screen.getByRole("button", { name: /暂缓建卡/ }),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/输入你的决定/), {
      target: { value: "仅显示在线节点" },
    });

    fireEvent.click(screen.getByRole("button", { name: /创建并执行/ }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]?.[0]?.autoStart).toBe(true);
    expect(onConfirm.mock.calls[0]?.[0]?.decisions).toEqual([
      { question: "是否包含离线节点？", answer: "仅显示在线节点" },
    ]);
  });
});
