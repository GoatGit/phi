import type { PluginSummary } from "@/lib/api/plugins";

export const visualId = "visual-studio";

export function isVisualPanel(plugin: PluginSummary | null) {
  return (
    plugin?.builtin === true &&
    plugin.id === visualId &&
    plugin.kind === "feature" &&
    plugin.hooks.includes("panel") &&
    plugin.panel?.entry === visualId
  );
}

export interface VisualHost {
  bots: { id: string; name: string }[];
  workspaces: { root: string; name: string }[];
  prepareDraft(
    request: {
      botId: string;
      root: string;
      text: string;
      png?: string;
    },
    signal: AbortSignal,
  ): Promise<void>;
}
