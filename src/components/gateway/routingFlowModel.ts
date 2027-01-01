import { appRouteGroup, type GatewayCatalog } from "@/lib/api/gateway";
import type {
  GatewayRequestTrace,
  GatewayTraceEvent,
  GatewayTracePage,
} from "@/lib/api/gateway";
import { ROUTABLE_APP_IDS } from "@/config/appConfig";
import type { AccessBinding } from "@/lib/api/access";
import { subscriptionIdFromBase } from "./subscriptionTemplates";

/**
 * 订阅直连用一个内部单成员组承载（登录态注入与续期仍由 PHI 网关负责）。
 * 后端只接受 [A-Za-z0-9-_.] 作为组 id，所以前缀和分隔符都用点号，
 * 供应商 id 里的其它字符替换成下划线；真正的供应商以组成员为准。
 */
export const SUB_DIRECT_GROUP_PREFIX = "phi-subdirect.";

const safeIdPart = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");

export const isSubDirectGroupId = (id: string | null | undefined): boolean =>
  Boolean(id && id.startsWith(SUB_DIRECT_GROUP_PREFIX));

export const subDirectGroupIdFor = (
  appId: string,
  supplierId: string,
): string =>
  `${SUB_DIRECT_GROUP_PREFIX}${safeIdPart(appId)}.${safeIdPart(supplierId)}`.slice(
    0,
    200,
  );

/** 订阅直连组对应的供应商：读组成员，不从 id 反解（id 经过了字符替换）。 */
export const subDirectSupplierOf = (
  catalog: GatewayCatalog | undefined,
  groupId: string | null | undefined,
): string | null => {
  if (!catalog || !isSubDirectGroupId(groupId)) return null;
  const group = catalog.groups?.find((g) => g.id === groupId);
  return group?.members.find((m) => m.supplierId)?.supplierId ?? null;
};

/** 后端 materialize_supplier_provider 落行的固定 id 前缀。 */
const SUPPLIER_PROVIDER_PREFIX = "gateway-supplier:";
/** 累加式应用不接受冒号，供应商行改用连字符前缀。 */
const SUPPLIER_PROVIDER_SAFE_PREFIX = "gateway-supplier-";

/** 应用的直连供应商行 → 池内供应商 id；其它直连目标（官方登录等）返回 null。 */
export function supplierIdOf(
  providerId: string | null | undefined,
): string | null {
  if (!providerId) return null;
  if (providerId.startsWith(SUPPLIER_PROVIDER_PREFIX)) {
    return providerId.slice(SUPPLIER_PROVIDER_PREFIX.length);
  }
  if (providerId.startsWith(SUPPLIER_PROVIDER_SAFE_PREFIX)) {
    return providerId.slice(SUPPLIER_PROVIDER_SAFE_PREFIX.length);
  }
  return null;
}

const bindingAppId = (id: string) => `binding:${id}`;
const traceAppId = (trace: GatewayRequestTrace) =>
  trace.bindingId ? bindingAppId(trace.bindingId) : trace.appId;

export type FlowState = "active" | "completed" | "failed" | "unknown";

/** 侧栏点了某个路由专用应用：路由页据此打开它的「设置应用路由」。
 *  nonce 让重复点击同一个应用也重新触发。 */
export interface RouteAppRequest {
  appId: string;
  nonce: number;
}

/** One deduplicated upstream attempt inside a request's flow line. */
export interface FlowAttempt {
  key: string;
  supplierId: string;
  supplierName: string;
  model: string;
  groupPath: string[];
  state: FlowState;
  attempts: number[];
  latestOutcome: string;
}

/** A single app's flow line, built from that app's latest request. */
export interface FlowLane {
  appId: string;
  trace: GatewayRequestTrace;
  live: boolean;
  groupKey: string;
  groupName: string;
  groupStrategy: string | null;
  /** 真实目录组 id；旧版策略没有。 */
  groupId: string | null;
  /** 快照里的启用状态；旧版策略没有。 */
  groupEnabled: boolean | null;
  attempts: FlowAttempt[];
}

export interface FlowGroupNode {
  key: string;
  name: string;
  strategy: string | null;
  /** 真实目录组的 id；旧版策略占位节点或直连节点为 null。 */
  groupId: string | null;
  /** null 表示只存在于历史快照，当前目录里没有。 */
  enabled: boolean | null;
  /** 节点类型：常规路由组 / 订阅直连 / 供应商直连。 */
  kind?: "group" | "subscription" | "supplier";
  /** 直连目标是否为 PHI 托管订阅账号。 */
  isSubscription?: boolean;
  /** 直连节点在第四列对应的模型出口 keys。 */
  outletKeys?: string[];
}

export interface FlowOutletNode {
  key: string;
  supplierName: string;
  model: string;
  /** null = 只存在于当前配置中，尚无请求经过。 */
  state: FlowState | null;
  /** 是否属于 PHI 托管的订阅账号。 */
  isSubscription?: boolean;
}

export interface FlowProviderModel {
  key: string;
  model: string;
  state: FlowState | null;
  activeCount: number;
}

export interface FlowProviderNode {
  key: string;
  supplierId: string;
  supplierName: string;
  isSubscription: boolean;
  models: FlowProviderModel[];
  state: FlowState | null;
  activeCount: number;
}

/** A configured app→group edge and the group's model outlets. 应用最多连一个
 *  组；外部密钥可以选择多个组，因此用列表表示。 */
export interface StaticFlowRoute {
  groupKey: string;
  outletKeys: string[];
}

/** One app row: its configured connection (always drawn) plus the latest
 * request lane (colored overlay, absent when the app has no traffic). */
export interface FlowAppEntry {
  /** 节点身份：内置应用 id 或 binding:<密钥 id>。 */
  appId: string;
  binding?: AccessBinding;
  lane: FlowLane | null;
  /** True when the row comes from the catalog roster (gray base layer). */
  configured: boolean;
  /** 配置层要画的 app→组路线；空表示这个应用没有固定组。 */
  staticRoutes: StaticFlowRoute[];
  /** 订阅直连出口模型（保留兼容，连线改为应用 → 第3列直连节点 → 模型）。 */
  subDirectOutletKeys?: string[];
  /** 订阅直连在第 3 列对应的直连节点 key（不经 φ）。 */
  subDirectNodeKeys?: string[];
  /** 供应商直连出口：应用把密钥直接写进原生配置，请求不经过 φ，
   *  因此只画配置线，永远没有流量动画。 */
  directOutletKeys?: string[];
  /** 供应商直连在第 3 列对应的直连节点 key（不经 φ）。 */
  directNodeKeys?: string[];
}

export interface FlowTimelineStep {
  laneKey: string;
  attemptKey: string;
  at: number;
}

/** Lane colors distinguish apps; the palette slot comes from the app itself
 *  (not from its row position) so re-sorting the list — e.g. when an app
 *  starts sending traffic — never repaints lines the user is already reading. */
export const FLOW_LANE_COLORS = [
  "#3b82f6",
  "#f97316",
  "#10b981",
  "#a855f7",
  "#ec4899",
  "#14b8a6",
  "#eab308",
  "#6366f1",
  "#0ea5e9",
  "#a3e635",
];

/** 配置清单顺序：既是排序的稳定兜底，也让已知应用各自拿到固定的颜色槽位。 */
const APP_ORDER = new Map<string, number>(
  ROUTABLE_APP_IDS.map((appId, index) => [appId, index]),
);

const appOrderIndex = (appId: string) =>
  APP_ORDER.get(appId) ?? Number.MAX_SAFE_INTEGER;

export function laneColor(appId: string): string {
  const known = APP_ORDER.get(appId);
  if (known !== undefined) {
    return FLOW_LANE_COLORS[known % FLOW_LANE_COLORS.length];
  }
  // 历史轨迹里可能出现清单外的应用，稳定散列到同一个色板。
  let hash = 0;
  for (let index = 0; index < appId.length; index += 1) {
    hash = (hash * 31 + appId.charCodeAt(index)) >>> 0;
  }
  return FLOW_LANE_COLORS[hash % FLOW_LANE_COLORS.length];
}

/** 应用行的三档优先级：进行中的请求最该被看到；其次是接入了路由组（或旧
 *  策略里跑过流量）的应用；最后是还没接入的。
 *  同一档内**只按配置清单顺序**，不再按最近请求时间：每 5 秒轮询一次，一有
 *  新请求整列就重排，用户刚想点的节点会跑掉，筛选时也会看到列表整体换位。 */
export function flowAppRank(entry: FlowAppEntry): number {
  if (entry.lane?.live) return 0;
  if (
    entry.staticRoutes.length > 0 ||
    (entry.subDirectOutletKeys?.length ?? 0) > 0 ||
    (entry.directOutletKeys?.length ?? 0) > 0 ||
    entry.lane
  )
    return 1;
  return 2;
}

/** 同一档内按配置清单顺序（而不是字母序），保证同一份数据每次都排出同样的
 *  顺序，不会在刷新之间跳动。 */
export function compareFlowApps(a: FlowAppEntry, b: FlowAppEntry): number {
  const rank = flowAppRank(a) - flowAppRank(b);
  if (rank !== 0) return rank;
  const order = appOrderIndex(a.appId) - appOrderIndex(b.appId);
  if (order !== 0) return order;
  return a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0;
}

const waiting = (outcome: string) =>
  outcome === "pending" || outcome === "upstream_accepted";

/** Accepted upstream headers are not a completed response. The request's
 * terminal outcome determines the final accepted attempt's actual result. */
export function flowEventOutcome(
  trace: GatewayRequestTrace,
  index: number,
): string {
  const outcome = trace.events[index]?.outcome;
  if (outcome == null) return trace.outcome;
  return waiting(outcome) &&
    index === trace.events.length - 1 &&
    !waiting(trace.outcome)
    ? trace.outcome
    : outcome;
}

/** Active requests win over history for the same app because they are the
 * newest routing decisions still in flight. */
export function latestTracePerApp(
  page: GatewayTracePage,
): GatewayRequestTrace[] {
  const merged = [
    ...new Map(
      [...page.traces, ...page.active].map((trace) => [trace.id, trace]),
    ).values(),
  ].sort((a, b) => a.createdAt - b.createdAt);
  const latest = new Map<string, GatewayRequestTrace>();
  for (const trace of merged) latest.set(traceAppId(trace), trace);
  for (const trace of page.active) latest.set(traceAppId(trace), trace);
  return [...latest.values()].sort((a, b) =>
    traceAppId(a).localeCompare(traceAppId(b)),
  );
}

/** Collapse repeated events onto the same attempt so one flow line may carry
 * several attempt numbers instead of duplicating outlet nodes. */
export function laneAttempts(
  trace: GatewayRequestTrace,
  live: boolean,
): FlowAttempt[] {
  const byKey = new Map<string, FlowAttempt>();
  trace.events.forEach((event: GatewayTraceEvent, index: number) => {
    const key = attemptKey(event);
    const outcome = flowEventOutcome(trace, index);
    let attempt = byKey.get(key);
    if (!attempt) {
      attempt = {
        key,
        supplierId: event.supplierId,
        supplierName: event.supplierName || event.supplierId,
        model: event.model,
        groupPath: event.groupPath ?? [],
        state: "unknown",
        attempts: [],
        latestOutcome: outcome,
      };
      byKey.set(key, attempt);
    }
    if (event.supplierName) attempt.supplierName = event.supplierName;
    attempt.latestOutcome = outcome;
    attempt.attempts.push(index + 1);
    attempt.state = waiting(outcome)
      ? live && index === trace.events.length - 1
        ? "active"
        : "unknown"
      : outcome === "completed"
        ? "completed"
        : "failed";
  });
  return [...byKey.values()];
}

function attemptKey(event: GatewayTraceEvent): string {
  return [event.supplierId, event.model, ...(event.groupPath ?? [])].join("|");
}

function outletKey(attempt: FlowAttempt): string {
  return `${attempt.supplierId}|${attempt.model}`;
}

/** Flatten a group's enabled members into supplier+model outlets, recursing
 * into nested groups with a cycle guard. */
export function flattenGroupMembers(
  catalog: GatewayCatalog,
  groupId: string,
  seen = new Set<string>(),
): { key: string; supplierName: string; model: string }[] {
  if (seen.has(groupId)) return [];
  seen.add(groupId);
  const group = catalog.groups?.find((item) => item.id === groupId);
  if (!group) return [];
  const outlets: { key: string; supplierName: string; model: string }[] = [];
  for (const member of group.members) {
    if (!member.enabled) continue;
    if (member.groupId) {
      outlets.push(...flattenGroupMembers(catalog, member.groupId, seen));
      continue;
    }
    if (!member.supplierId) continue;
    const supplier = catalog.suppliers.find((s) => s.id === member.supplierId);
    outlets.push({
      key: `${member.supplierId}|${member.model}`,
      supplierName: supplier?.name || member.supplierId,
      model: member.model,
    });
  }
  return outlets;
}

/** Collapse a historical request model name to what is still meaningful.
 *  Early builds published route groups as `group/<group id>`; the id is a
 *  UUID and means nothing to a user, while today's catalog publishes the
 *  group's own name. Traces keep the model name they were served with, so the
 *  flow diagram would keep showing the old UUID long after the alias changed.
 *  Map any `group/<id>` or `group/<id>/<model>` back to `group/<name>`; names
 *  (and every other model) pass through unchanged. */
export function readableRequestModel(
  model: string | undefined,
  catalog?: GatewayCatalog,
): string {
  if (!model) return "";
  const groups = catalog?.groups ?? [];
  for (const group of groups) {
    const legacy = `group/${group.id}`;
    if (model === legacy) return `group/${group.name}`;
    if (model.startsWith(`${legacy}/`)) {
      return `group/${group.name}/${model.slice(legacy.length + 1)}`;
    }
  }
  return model;
}

/** Build the four-column graph. The configured topology (every gateway app,
 * its connected route group and the group's member models from today's
 * catalog) is always drawn as the base layer; the latest request per app
 * overlays it as that app's colored lane. Traffic-only groups and models
 * keep their historical snapshot names. */
export function buildRoutingFlow(
  page: GatewayTracePage,
  catalog?: GatewayCatalog,
  bindings: readonly AccessBinding[] = [],
  /** appId → 池内供应商 id：当前处于供应商直连（不经 φ）的应用。 */
  directSuppliers: Readonly<Record<string, string>> = {},
): {
  apps: FlowAppEntry[];
  lanes: FlowLane[];
  groups: FlowGroupNode[];
  /** 第 3 列下方展示的直连目标（订阅直连 / 供应商直连），连线不经过 φ。 */
  directNodes: FlowGroupNode[];
  /** 第 4 列按提供商/订阅聚合后的主通道节点。 */
  routedProviders: FlowProviderNode[];
  /** 第 4 列按提供商/订阅聚合后的直连通道节点。 */
  directProviders: FlowProviderNode[];
  /** 活跃并发请求数（解决同一应用多个 Bot 不同模型并发时的显示）。 */
  activeByApp: Record<string, number>;
  activeByGroup: Record<string, number>;
  outlets: FlowOutletNode[];
  liveCount: number;
} {
  const activeIds = new Set(page.active.map((trace) => trace.id));
  const lanes: FlowLane[] = latestTracePerApp(page).map((trace) => {
    const rootGroup = trace.decision?.groups.find(
      (group) => group.id === trace.decision?.groupId,
    );
    const groupName = rootGroup?.name || trace.policy.name || trace.policy.id;
    return {
      appId: traceAppId(trace),
      trace,
      live: activeIds.has(trace.id),
      groupKey: rootGroup
        ? `group:${rootGroup.id}`
        : `policy:${trace.appId}:${trace.policy.id}`,
      groupName,
      groupStrategy: rootGroup?.strategy ?? null,
      groupId: rootGroup?.id ?? null,
      groupEnabled: rootGroup?.enabled ?? null,
      attempts: laneAttempts(trace, activeIds.has(trace.id)),
    };
  });
  const traceGroups = new Map<string, FlowGroupNode>();
  const traceOutlets = new Map<string, FlowOutletNode>();
  for (const lane of lanes) {
    if (!traceGroups.has(lane.groupKey)) {
      traceGroups.set(lane.groupKey, {
        key: lane.groupKey,
        name: lane.groupName,
        strategy: lane.groupStrategy,
        groupId: lane.groupId,
        enabled: lane.groupEnabled,
      });
    }
    for (const attempt of lane.attempts) {
      const key = outletKey(attempt);
      const existing = traceOutlets.get(key);
      if (!existing) {
        traceOutlets.set(key, {
          key,
          supplierName: attempt.supplierName,
          model: attempt.model,
          state: attempt.state,
        });
      } else if (attempt.state !== "unknown") {
        existing.state = attempt.state;
      }
    }
  }
  // Configured base layer: every app, its connected group and the group's
  // enabled member models — present even when no request ever ran.
  const staticOutlets = new Map<string, FlowOutletNode>();
  const staticByApp = new Map<string, StaticFlowRoute[]>();
  const subDirectByApp = new Map<string, string[]>();
  const subDirectNodeKeysByApp = new Map<string, string[]>();
  const directNodes = new Map<string, FlowGroupNode>();
  const isSupplierSub = (supplierId: string) => {
    const supplier = catalog?.suppliers.find((s) => s.id === supplierId);
    return Boolean(subscriptionIdFromBase(supplier?.endpoint.baseUrl));
  };
  const upsertDirectNode = (
    nodeKey: string,
    kind: "subscription" | "supplier",
    name: string,
    isSubscription: boolean,
    outletKeys: string[],
  ) => {
    const existing = directNodes.get(nodeKey);
    if (!existing) {
      directNodes.set(nodeKey, {
        key: nodeKey,
        name,
        strategy: null,
        groupId: null,
        enabled: true,
        kind,
        isSubscription,
        outletKeys: [...new Set(outletKeys)],
      });
      return;
    }
    const merged = new Set([...(existing.outletKeys ?? []), ...outletKeys]);
    existing.outletKeys = [...merged];
  };
  const addStaticRoute = (groupId: string): StaticFlowRoute => {
    const groupKey = `group:${groupId}`;
    const members = catalog ? flattenGroupMembers(catalog, groupId) : [];
    for (const member of members) {
      if (!staticOutlets.has(member.key)) {
        const sid = member.key.split("|")[0] ?? "";
        staticOutlets.set(member.key, {
          ...member,
          state: null,
          isSubscription: isSupplierSub(sid),
        });
      }
    }
    return { groupKey, outletKeys: members.map((member) => member.key) };
  };
  // 真实运行态处于「供应商直连」的应用（directSuppliers 来自 get_app_mode / getAppStatus）：
  // 切换直连时 catalog.policies 里的旧 connection/<app> 可能仍残留，必须以真实运行态为准，
  // 否则流转图会继续显示旧的路由组或订阅直连，且会产生无应用的幽灵直连节点。
  const activeDirectApps = new Set<string>();
  for (const [appId, supplierId] of Object.entries(directSuppliers)) {
    if (catalog?.suppliers.some((s) => s.id === supplierId)) {
      activeDirectApps.add(appId);
    }
  }
  if (catalog) {
    for (const appId of ROUTABLE_APP_IDS) {
      if (activeDirectApps.has(appId)) {
        staticByApp.set(appId, []);
        continue;
      }
      const groupId = appRouteGroup(catalog, appId);
      const group = groupId
        ? catalog.groups?.find((item) => item.id === groupId)
        : undefined;
      if (!group) {
        staticByApp.set(appId, []);
        continue;
      }
      if (isSubDirectGroupId(group.id)) {
        const members = flattenGroupMembers(catalog, group.id);
        const nodeKeys: string[] = [];
        for (const member of members) {
          const sid = member.key.split("|")[0] ?? "";
          // 订阅直连只出现在第 3 列「直连」分区，不强制展开到第 4 列模型列。
          const nodeKey = `subdirect:${sid}`;
          upsertDirectNode(
            nodeKey,
            "subscription",
            member.supplierName,
            true,
            [],
          );
          if (!nodeKeys.includes(nodeKey)) nodeKeys.push(nodeKey);
        }
        subDirectByApp.set(
          appId,
          members.map((m) => m.key),
        );
        subDirectNodeKeysByApp.set(appId, nodeKeys);
        staticByApp.set(appId, []);
        continue;
      }
      staticByApp.set(appId, [addStaticRoute(group.id)]);
    }
  }
  // 供应商直连：只出现在第 3 列「直连」分区，不强制展开到第 4 列模型列。
  const directByApp = new Map<string, string[]>();
  const directNodeKeysByApp = new Map<string, string[]>();
  for (const [appId, supplierId] of Object.entries(directSuppliers)) {
    if (!activeDirectApps.has(appId)) continue;
    const supplier = catalog?.suppliers.find((s) => s.id === supplierId);
    if (!supplier) continue;
    const model = supplier.models[0] ?? "";
    const key = `${supplier.id}|${model}`;
    const isSub = isSupplierSub(supplier.id);
    const nodeKey = `direct:${supplier.id}`;
    upsertDirectNode(
      nodeKey,
      isSub ? "subscription" : "supplier",
      supplier.name || supplier.id,
      isSub,
      [],
    );
    directByApp.set(appId, [key]);
    directNodeKeysByApp.set(appId, [nodeKey]);
  }
  // Union: 目录里的每个常规路由组都进入第三列（内部 sub-direct 组跳过，直连画到模型）。
  const groups = new Map<string, FlowGroupNode>();
  for (const group of catalog?.groups ?? []) {
    if (isSubDirectGroupId(group.id)) continue;
    groups.set(`group:${group.id}`, {
      key: `group:${group.id}`,
      name: group.name,
      strategy: group.strategy,
      groupId: group.id,
      enabled: group.enabled,
    });
  }
  for (const [key, node] of traceGroups) {
    if (node.groupId && isSubDirectGroupId(node.groupId)) continue;
    if (!groups.has(key)) groups.set(key, node);
  }
  const outlets = new Map(staticOutlets);
  for (const [key, node] of traceOutlets) {
    const existing = outlets.get(key);
    if (existing) existing.state = node.state;
    else outlets.set(key, node);
  }
  // 密钥的 allowedGroups 是它的路由范围：必须至少选一个组，流转图才能把
  // 密钥节点接到第三列；选择多个组时各画一条配置路线。
  const bindingByApp = new Map(
    bindings
      .filter((binding) => binding.tool === "external")
      .map((binding) => [bindingAppId(binding.id), binding]),
  );
  for (const [appId, binding] of bindingByApp) {
    const routes: StaticFlowRoute[] = [];
    for (const groupId of binding.allowedGroups) {
      const group = catalog?.groups?.find((item) => item.id === groupId);
      if (!group) continue;
      routes.push(addStaticRoute(group.id));
    }
    staticByApp.set(appId, routes);
  }
  const laneByApp = new Map(lanes.map((lane) => [lane.appId, lane]));
  const apps: FlowAppEntry[] = [
    ...new Set([
      ...(catalog ? ROUTABLE_APP_IDS : []),
      ...bindingByApp.keys(),
      ...lanes.map((lane) => lane.appId),
    ]),
  ]
    .map((appId) => {
      const routes = staticByApp.get(appId);
      const subDirectKeys = subDirectByApp.get(appId) ?? [];
      return {
        appId,
        binding: bindingByApp.get(appId),
        lane: laneByApp.get(appId) ?? null,
        // configured 只表示“经 φ 接入常规路由组”：订阅直连与供应商直连都放在直连通道，
        // 连线不经过 φ，不画应用→φ 的线。
        configured: (routes?.length ?? 0) > 0,
        staticRoutes: routes ?? [],
        subDirectOutletKeys: subDirectKeys,
        subDirectNodeKeys: subDirectNodeKeysByApp.get(appId) ?? [],
        directOutletKeys: directByApp.get(appId) ?? [],
        directNodeKeys: directNodeKeysByApp.get(appId) ?? [],
      };
    })
    .sort(compareFlowApps);

  // 并发统计：保留同一应用下多条 active 请求的真实数量，不再被 latestTracePerApp 掩盖。
  const activeByApp: Record<string, number> = {};
  const activeByGroup: Record<string, number> = {};
  const activeByOutlet = new Map<string, number>();
  for (const trace of page.active) {
    const appId = traceAppId(trace);
    activeByApp[appId] = (activeByApp[appId] ?? 0) + 1;
    const rootGroup = trace.decision?.groups.find(
      (g) => g.id === trace.decision?.groupId,
    );
    const groupKey = rootGroup
      ? `group:${rootGroup.id}`
      : `policy:${trace.appId}:${trace.policy.id}`;
    activeByGroup[groupKey] = (activeByGroup[groupKey] ?? 0) + 1;
    const latestEvent = trace.events.at(-1);
    if (latestEvent) {
      const oKey = `${latestEvent.supplierId}|${latestEvent.model}`;
      activeByOutlet.set(oKey, (activeByOutlet.get(oKey) ?? 0) + 1);
    }
  }

  // 聚合状态优先级：active > failed > unknown > completed > null
  const mergeFlowState = (
    current: FlowState | null,
    next: FlowState | null,
  ): FlowState | null => {
    if (!next) return current;
    if (!current) return next;
    const rank: Record<FlowState, number> = {
      active: 4,
      failed: 3,
      unknown: 2,
      completed: 1,
    };
    return rank[next] >= rank[current] ? next : current;
  };

  // 主泳道第 4 列：按提供商/订阅聚合全部 routed 模型（消除同一供应商重复平铺卡片）。
  const routedProvidersMap = new Map<string, FlowProviderNode>();
  for (const outlet of outlets.values()) {
    const [supplierId = "", model = ""] = outlet.key.split("|");
    const pKey = `provider:${supplierId}`;
    const activeCount = activeByOutlet.get(outlet.key) ?? 0;
    let node = routedProvidersMap.get(pKey);
    if (!node) {
      node = {
        key: pKey,
        supplierId,
        supplierName: outlet.supplierName,
        isSubscription: Boolean(
          outlet.isSubscription ?? isSupplierSub(supplierId),
        ),
        models: [],
        state: null,
        activeCount: 0,
      };
      routedProvidersMap.set(pKey, node);
    }
    node.models.push({
      key: outlet.key,
      model: model || outlet.model,
      state: outlet.state,
      activeCount,
    });
    node.state = mergeFlowState(node.state, outlet.state);
    node.activeCount += activeCount;
  }

  // 直连泳道第 4 列：仅收录当前被直连应用（订阅直连 / 供应商直连）指向的提供商/订阅。
  const directProvidersMap = new Map<string, FlowProviderNode>();
  for (const dNode of directNodes.values()) {
    const supplierId = dNode.key.replace(/^(subdirect|direct):/, "");
    const pKey = `direct-provider:${supplierId}`;
    if (!directProvidersMap.has(pKey)) {
      directProvidersMap.set(pKey, {
        key: pKey,
        supplierId,
        supplierName: dNode.name,
        isSubscription: Boolean(dNode.isSubscription),
        models: [],
        state: null,
        activeCount: 0,
      });
    }
  }

  return {
    apps,
    lanes,
    groups: [...groups.values()],
    directNodes: [...directNodes.values()],
    routedProviders: [...routedProvidersMap.values()],
    directProviders: [...directProvidersMap.values()],
    activeByApp,
    activeByGroup,
    outlets: [...outlets.values()],
    liveCount: lanes.filter((lane) => lane.live).length,
  };
}

/** Cross-app replay timeline: one step per recorded attempt event, ordered
 * by the event timestamps captured at request time. */
export function buildTimeline(lanes: FlowLane[]): FlowTimelineStep[] {
  const steps: FlowTimelineStep[] = [];
  for (const lane of lanes) {
    for (const attempt of lane.attempts) {
      for (const n of attempt.attempts) {
        const event = lane.trace.events[n - 1];
        steps.push({
          laneKey: lane.appId,
          attemptKey: attempt.key,
          at: event?.startedAt ?? lane.trace.createdAt + n * 1000,
        });
      }
    }
  }
  return steps.sort((a, b) => a.at - b.at);
}

/** Resolve which pieces of a lane are visible at a replay step. `step`
 * indexes into the timeline; `null` shows the final full state. */
export function lanePlayback(
  lane: FlowLane,
  timeline: FlowTimelineStep[],
  step: number | null,
): {
  visible: boolean;
  done: boolean;
  headAttempt: string | null;
  attemptVisible: (attempt: FlowAttempt) => boolean;
} {
  const indexes = timeline
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.laneKey === lane.appId);
  if (step === null) {
    return {
      visible: true,
      done: true,
      headAttempt: null,
      attemptVisible: () => true,
    };
  }
  const played = indexes.filter(({ index }) => index <= step);
  const visible = played.length > 0;
  const done = visible && played.length === indexes.length;
  const head = played.at(-1)?.item.attemptKey ?? null;
  return {
    visible,
    done,
    headAttempt: visible && !done ? head : null,
    attemptVisible: (attempt) =>
      visible && played.some(({ item }) => item.attemptKey === attempt.key),
  };
}

/** Final line style for a lane once every replay step has passed. */
export function laneFinalState(lane: FlowLane): FlowState {
  if (lane.live) return "active";
  return lane.trace.outcome === "completed" ? "completed" : "failed";
}
