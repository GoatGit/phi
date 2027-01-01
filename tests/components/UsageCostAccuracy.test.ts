import { aggregateSummaries } from "@/components/usage/UsageHero";
import { it, expect } from "vitest";
import { fmtUsd, parseFiniteNumber } from "@/components/usage/format";
it("不足一美分的正费用不能显示为零", () => {
  expect(fmtUsd(0.001, 2)).toBe("<$0.01");
  expect(fmtUsd(0, 2)).toBe("$0.00");
  expect(fmtUsd(0.001, 6)).toBe("$0.001000");
});
it("不能把部分可解析的费用当成有效账单", () => {
  expect(parseFiniteNumber("2.50oops")).toBeNull();
  expect(parseFiniteNumber(" 1.5e-2 ")).toBe(0.015);
  expect(parseFiniteNumber(" ")).toBeNull();
});

it("有请求但缺价格时合计保持未知，空应用不影响已知费用", () => {
  const empty = aggregateSummaries([]);
  const paid = { ...empty, totalRequests: 2, totalCost: "0.12" };
  const unknown = { ...empty, totalCost: "" };
  expect(aggregateSummaries([paid, unknown]).totalCost).toBe("0.120000");
  const mixed = aggregateSummaries([paid, { ...unknown, totalRequests: 1 }]);
  expect(mixed.totalRequests).toBe(3);
  expect(parseFiniteNumber(mixed.totalCost)).toBeNull();
});

import { costTrial } from "@/components/usage/costTrial";
it("只推荐样本充足、用量接近且成功率不降的对照模型", () => {
  const a = {
    model: "a",
    requestCount: 100,
    totalTokens: 10000,
    totalCost: "100",
    avgCostPerRequest: "1",
    successRate: 100,
  };
  const b = {
    ...a,
    model: "b",
    requestCount: 50,
    totalTokens: 5000,
    totalCost: "40",
  };
  expect(costTrial([b, a])).toEqual({
    primary: "a",
    candidate: "b",
    percent: 20,
  });
  for (const patch of [
    { requestCount: 29 },
    { successRate: 99 },
    { totalTokens: 6100 },
    { totalCost: "0" },
    { totalCost: "unknown" },
    { totalCost: "49" },
  ]) {
    expect(costTrial([a, { ...b, ...patch }])).toBeNull();
  }
});
