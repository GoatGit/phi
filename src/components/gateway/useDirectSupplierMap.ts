import { useQueries } from "@tanstack/react-query";
import {
  ROUTABLE_APP_IDS,
  isLocalRoutableAppId,
  isProxyAppId,
} from "@/config/appConfig";
import type { AppId } from "@/lib/api/types";
import { gatewayApi, providersApi } from "@/lib/api";
import { proxyApi } from "@/lib/api/proxy";
import { supplierIdOf } from "./routingFlowModel";

/**
 * 当前处于「供应商直连」的应用：应用把池内供应商直接写进原生配置，
 * 请求不经过 PHI 网关。流转图据此画一条绕开 φ 的配置线（没有流量可看）。
 *
 * - 代理类应用（Claude Code / Codex / Gemini…）读 get_app_mode：mode 为 direct
 *   且直连那家是池内供应商落成的行。
 * - 有供应商表的累加式应用读接入状态：未接入路由时，当前供应商若是池内供应商
 *   落成的行，就算供应商直连。
 * - 路由专用应用与 System One 没有直连，不参与。
 */
export function useDirectSupplierMap(enabled = true): Record<string, string> {
  const providerApps = ROUTABLE_APP_IDS.filter(
    (app) => !isLocalRoutableAppId(app) && app !== "typesafe",
  );
  const results = useQueries({
    queries: providerApps.map((app) => ({
      queryKey: ["gateway", "direct-supplier", app] as const,
      enabled,
      refetchInterval: 5000,
      staleTime: 4000,
      queryFn: async (): Promise<string | null> => {
        if (isProxyAppId(app)) {
          const mode = await proxyApi.getAppMode(app);
          if (!mode || mode.mode !== "direct") return null;
          return supplierIdOf(mode.directProviderId);
        }
        const status = await gatewayApi.getAppStatus(app);
        if (status?.attached) return null;
        const current = await providersApi.getCurrent(app as AppId);
        return supplierIdOf(current);
      },
    })),
  });
  const map: Record<string, string> = {};
  providerApps.forEach((app, index) => {
    const supplierId = results[index]?.data;
    if (supplierId) map[app] = supplierId;
  });
  return map;
}
