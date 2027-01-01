/**
 * 统一「3 行决策卡」评估辅助（百人并发审批减负）：
 * 用确定性规则计算风险等级（低/中/高）与验证证据红绿灯（全绿/有失败/未验证），
 * 避免人逐个翻阅几千字聊天记录与原始 diff。
 */

export type DecisionRiskLevel = "low" | "medium" | "high";
export type VerificationLight = "pass" | "fail" | "none";

export interface DecisionCardSummary {
  riskLevel: DecisionRiskLevel;
  riskLabel: string;
  light: VerificationLight;
  lightLabel: string;
  tldr: string;
}

export function assessReviewDecision(item: {
  state: string;
  files: number;
  added: number;
  deleted: number;
  branch?: string | null;
  unsentNotes?: number;
  detail?: string | null;
  evidenceCommands?: Array<{ status: string }> | null;
}): DecisionCardSummary {
  const cmds = item.evidenceCommands ?? [];
  const hasFail = cmds.some((c) => c.status === "fail");
  const allPass = cmds.length > 0 && cmds.every((c) => c.status === "pass");

  let light: VerificationLight = "none";
  let lightLabel = "未报告验证";
  if (hasFail) {
    light = "fail";
    lightLabel = "验证有失败";
  } else if (allPass) {
    light = "pass";
    lightLabel = `验证全绿 (${cmds.length})`;
  } else if (cmds.length > 0) {
    light = "none";
    lightLabel = `部分验证 (${cmds.length})`;
  }

  const churn = item.added + item.deleted;
  let riskLevel: DecisionRiskLevel = "low";
  if (
    item.state === "failed" ||
    light === "fail" ||
    churn >= 500 ||
    item.files >= 15
  ) {
    riskLevel = "high";
  } else if (
    item.state === "needs-you" ||
    Boolean(item.branch && item.files > 0) ||
    (item.unsentNotes ?? 0) > 0 ||
    churn >= 100
  ) {
    riskLevel = "medium";
  }

  const riskLabel =
    riskLevel === "high"
      ? "高风险"
      : riskLevel === "medium"
        ? "需核对"
        : "低风险";

  const parts: string[] = [];
  if (item.state === "failed") parts.push("执行失败");
  else if (item.state === "needs-you") parts.push("待人工确认");
  else parts.push("已完成");
  if (item.files > 0)
    parts.push(`${item.files} 文件 (+${item.added}/−${item.deleted})`);
  else parts.push("无文件改动");
  parts.push(lightLabel);
  if (item.detail?.trim()) {
    parts.push(item.detail.trim().slice(0, 80));
  }

  return {
    riskLevel,
    riskLabel,
    light,
    lightLabel,
    tldr: parts.join(" · "),
  };
}
