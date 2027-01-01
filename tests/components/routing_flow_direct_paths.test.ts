import { describe, expect, it } from "vitest";
import type { GatewayCatalog, GatewayTracePage } from "@/lib/api/gateway";
import {
  buildRoutingFlow,
  isSubDirectGroupId,
  subDirectGroupIdFor,
  subDirectSupplierOf,
  supplierIdOf,
} from "@/components/gateway/routingFlowModel";
import { SUBSCRIPTION_BASE } from "@/components/gateway/subscriptionTemplates";

const emptyPage: GatewayTracePage = {
  traces: [],
  active: [],
  members: [],
  total: 0,
  retainedSince: 0,
  summary: {
    requests: 0,
    completed: 0,
    failed: 0,
    interrupted: 0,
    failovers: 0,
    inputTokens: 0,
    outputTokens: 0,
    unknownUsage: 0,
    unknownCost: 0,
    estimatedCost: "0",
    classifierCalls: 0,
    classifierCost: "0",
    classifierUnknownCost: 0,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
  },
};

type Group = NonNullable<GatewayCatalog["groups"]>[number];
const baseGroup = (overrides: Partial<Group> & { id: string }): Group => ({
  name: overrides.id,
  enabled: true,
  appIds: [],
  strategy: "ordered",
  members: [],
  sessionAffinity: false,
  affinityTtlSeconds: 600,
  failover: false,
  maxAttempts: 1,
  streamingFirstByteTimeout: 60,
  streamingIdleTimeout: 120,
  nonStreamingTimeout: 120,
  rules: [],
  ...overrides,
});

// 订阅供应商的 id 带冒号，验证组 id 仍然只含后端允许的字符。
const SUB_ID = "sub:chatgpt/codex@me";
const subGroupId = subDirectGroupIdFor("codex", SUB_ID);

const catalog: GatewayCatalog = {
  revision: 3,
  suppliers: [
    {
      id: SUB_ID,
      name: "ChatGPT (Codex)",
      endpoint: {
        protocol: "openai_responses",
        baseUrl: `${SUBSCRIPTION_BASE}codex`,
      },
      models: ["gpt-6.1-terra"],
    },
    {
      id: "krill",
      name: "krill-ai",
      endpoint: { protocol: "openai_responses", baseUrl: "https://krill.test" },
      models: ["gpt-5.6-terra"],
    },
  ],
  policies: [
    {
      id: "connection/codex",
      name: "Codex connection",
      appId: "codex",
      enabled: true,
      matchModel: "",
      priority: 0,
      failover: false,
      candidates: [],
      groupId: subGroupId,
    },
  ],
  groups: [
    baseGroup({ id: "shared", name: "路由2", appIds: ["claude"] }),
    baseGroup({
      id: subGroupId,
      name: "ChatGPT (Codex)",
      appIds: ["codex"],
      members: [
        {
          id: `${subGroupId}.m1`,
          supplierId: SUB_ID,
          model: "gpt-6.1-terra",
          enabled: true,
          weight: 100,
        },
      ],
    }),
  ],
};

describe("routing flow · direct paths", () => {
  it("builds subscription-direct group ids the backend accepts", () => {
    // 后端 validate: 组 id 仅允许 [A-Za-z0-9-_.]。
    expect(subGroupId).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(isSubDirectGroupId(subGroupId)).toBe(true);
    expect(isSubDirectGroupId("shared")).toBe(false);
    // 真实供应商从组成员读出，不受 id 字符替换影响。
    expect(subDirectSupplierOf(catalog, subGroupId)).toBe(SUB_ID);
    expect(subDirectSupplierOf(catalog, "shared")).toBeNull();
  });

  it("maps materialized supplier rows back to pool supplier ids", () => {
    expect(supplierIdOf("gateway-supplier:krill")).toBe("krill");
    expect(supplierIdOf("gateway-supplier-krill")).toBe("krill");
    expect(supplierIdOf("official-login")).toBeNull();
    expect(supplierIdOf(null)).toBeNull();
  });

  it("places subscription direct in column 3 directNodes without going through φ or expanding column 4", () => {
    const { apps, groups, directNodes, outlets } = buildRoutingFlow(
      emptyPage,
      catalog,
    );
    const codex = apps.find((a) => a.appId === "codex")!;
    // 不经过 φ：configured 为 false，直接连向第 3 列 directNodes。
    expect(codex.configured).toBe(false);
    expect(codex.staticRoutes).toEqual([]);
    expect(codex.subDirectOutletKeys).toEqual([`${SUB_ID}|gpt-6.1-terra`]);
    expect(codex.subDirectNodeKeys).toEqual([`subdirect:${SUB_ID}`]);
    // 内部组不出现在常规路由组列。
    expect(groups.map((g) => g.name)).toEqual(["路由2"]);
    expect(directNodes).toContainEqual(
      expect.objectContaining({
        key: `subdirect:${SUB_ID}`,
        kind: "subscription",
        name: "ChatGPT (Codex)",
        isSubscription: true,
        outletKeys: [],
      }),
    );
    // 不强制往第 4 列模型列展开直连供应商的模型。
    expect(outlets.find((o) => o.key === `${SUB_ID}|gpt-6.1-terra`)).toBeUndefined();
  });

  it("places supplier direct in column 3 directNodes without touching φ or expanding column 4", () => {
    const { apps, directNodes, outlets } = buildRoutingFlow(
      emptyPage,
      catalog,
      [],
      { gemini: "krill" },
    );
    const gemini = apps.find((a) => a.appId === "gemini")!;
    // 不经 φ：不算 configured（不会画 app→φ 的线），直接连向第 3 列直连节点。
    expect(gemini.configured).toBe(false);
    expect(gemini.staticRoutes).toEqual([]);
    expect(gemini.directOutletKeys).toEqual(["krill|gpt-5.6-terra"]);
    expect(gemini.directNodeKeys).toEqual(["direct:krill"]);
    expect(directNodes).toContainEqual(
      expect.objectContaining({
        key: "direct:krill",
        kind: "supplier",
        name: "krill-ai",
        isSubscription: false,
        outletKeys: [],
      }),
    );
    expect(outlets.find((o) => o.key === "krill|gpt-5.6-terra")).toBeUndefined();
  });

  it("prefers runtime direct supplier over a stale connection policy in catalog", () => {
    const { apps, directNodes } = buildRoutingFlow(emptyPage, catalog, [], {
      codex: "krill",
    });
    const codex = apps.find((a) => a.appId === "codex")!;
    expect(codex.configured).toBe(false);
    expect(codex.directOutletKeys).toEqual(["krill|gpt-5.6-terra"]);
    expect(codex.directNodeKeys).toEqual(["direct:krill"]);
    expect(codex.subDirectOutletKeys).toEqual([]);
    expect(codex.subDirectNodeKeys).toEqual([]);
    // 旧的订阅直连节点不会作为幽灵节点残留在第 3 列。
    expect(directNodes).toEqual([
      expect.objectContaining({
        key: "direct:krill",
        kind: "supplier",
        name: "krill-ai",
        isSubscription: false,
        outletKeys: [],
      }),
    ]);
  });
});
