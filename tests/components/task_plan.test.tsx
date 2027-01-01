import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  parseInlinePlanGate,
  parseTaskPlanFromText,
  stripIncompleteTaskPlanTail,
  stripTaskPlanBlock,
  type TaskPlanDraft,
} from "@/lib/api/taskPlan";
import { TaskPlanCard } from "@/components/bots/TaskPlanCard";
import { PlanGateCard } from "@/components/bots/PlanGateCard";

const mockResolveGate = vi.fn().mockResolvedValue({});

vi.mock("@/lib/api/taskPlan", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/taskPlan")>();
  return {
    ...actual,
    taskPlanApi: {
      ...actual.taskPlanApi,
      preflight: vi.fn().mockResolvedValue({ ok: true, issues: [] }),
      resolveGate: (...args: unknown[]) => mockResolveGate(...args),
    },
  };
});

describe("taskPlan protocol helpers", () => {
  it("parses valid block, skips fenced examples, and strips cleanly", () => {
    const text = [
      "建议拆成三步：",
      "```md",
      '[[TASK_PLAN]]{"title":"示例","steps":[{"key":"x","title":"忽略"}]}[[/TASK_PLAN]]',
      "```",
      "[[TASK_PLAN]]",
      "```json",
      JSON.stringify({
        id: "plan-1",
        title: "每日社区洞察",
        mode: "recurring",
        schedule: { kind: "daily", expr: "09:00" },
        steps: [
          {
            key: "s1",
            title: "采集动态",
            assigneeBotId: "lead",
            dependsOn: [],
            acceptance: ["输出增量"],
            gate: "auto",
          },
          {
            key: "s2",
            title: "群内评估",
            assigneeBotId: "lead",
            dependsOn: ["s1"],
            acceptance: ["≤5条候选"],
            gate: "group-approval",
          },
        ],
      }),
      "```",
      "[[/TASK_PLAN]]",
    ].join("\n");

    const parsed = parseTaskPlanFromText(text);
    expect(parsed?.id).toBe("plan-1");
    expect(parsed?.steps).toHaveLength(2);
    expect(parsed?.steps[1].gate).toBe("group-approval");
    expect(stripTaskPlanBlock(text)).toContain("建议拆成三步：");
    expect(stripTaskPlanBlock(text)).not.toContain('"plan-1"');
    expect(stripIncompleteTaskPlanTail('你好\n[[TASK_PLAN]]{"title"')).toBe(
      "你好",
    );
  });

  it("parses inline plan gate payload", () => {
    const gate = parseInlinePlanGate(
      `[[PHI_PLAN_GATE:${JSON.stringify({
        planId: "p1",
        planTitle: "洞察计划",
        root: "/repo",
        stepKey: "s2",
        stepTitle: "群内评估",
        taskId: "TASK-10",
        cycle: 1,
        outcome: "建议新增 2 条需求",
        artifacts: [],
        nextStepTitles: ["写入 docs/IDEAS.md"],
      })}]]`,
    );
    expect(gate?.planId).toBe("p1");
    expect(gate?.nextStepTitles).toEqual(["写入 docs/IDEAS.md"]);
    expect(parseInlinePlanGate("普通消息")).toBeNull();
  });
});

describe("TaskPlanCard & PlanGateCard", () => {
  it("renders editable TaskPlanCard and confirms normalized plan", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const plan: TaskPlanDraft = {
      id: "plan-ui",
      title: "监控与入池",
      summary: "先调研再审批",
      mode: "recurring",
      schedule: { kind: "daily", expr: "09:00" },
      steps: [
        {
          key: "s1",
          title: "采集动态",
          description: "",
          assigneeBotId: "lead",
          dependsOn: [],
          acceptance: ["附来源链接"],
          sharedFiles: [],
          gate: "auto",
        },
        {
          key: "s2",
          title: "写入 IDEAS",
          description: "",
          assigneeBotId: "pm",
          dependsOn: ["s1"],
          acceptance: ["更新统计"],
          sharedFiles: ["docs/IDEAS.md"],
          gate: "group-approval",
        },
      ],
    };

    render(
      <TaskPlanCard
        plan={plan}
        bots={[
          { id: "lead", name: "Lead" },
          { id: "pm", name: "产品经理" },
        ]}
        defaultWorkspaceRoot="/repo"
        defaultThreadId="thread-1"
        submitting={false}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText(/监控与入池/)).toBeTruthy();
    fireEvent.click(screen.getByText("确认并启动（2 步）"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const submitted = onConfirm.mock.calls[0][0] as TaskPlanDraft;
    expect(submitted.workspaceRoot).toBe("/repo");
    expect(submitted.threadId).toBe("thread-1");
    expect(submitted.schedule).toEqual({ kind: "daily", expr: "09:00" });
  });

  it("resolves PlanGateCard approval with optional feedback", async () => {
    render(
      <PlanGateCard
        gate={{
          planId: "plan-ui",
          planTitle: "监控与入池",
          root: "/repo",
          stepKey: "s2",
          stepTitle: "群内评估",
          taskId: "TASK-2",
          cycle: 1,
          outcome: "筛选出 2 条需求",
          artifacts: [],
          nextStepTitles: ["写入 docs/IDEAS.md"],
        }}
      />,
    );

    fireEvent.change(screen.getByLabelText("审批补充意见"), {
      target: { value: "只保留第 1 条" },
    });
    fireEvent.click(screen.getByText("同意进入下一步"));
    await waitFor(() =>
      expect(mockResolveGate).toHaveBeenCalledWith(
        "plan-ui",
        "s2",
        "approve",
        "只保留第 1 条",
      ),
    );
    expect(await screen.findByText("已同意并解锁下游步骤")).toBeTruthy();
  });
});
