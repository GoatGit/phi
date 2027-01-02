export type VariantEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface GroupedModelEntry {
  baseName: string;
  /** 按推理档位映射的原生模型名 */
  variants: Partial<Record<VariantEffort, string>>;
  /** 非变体模型的原始名称 */
  rawModel?: string;
  /** 全部原始模型名（保持目录原始顺序） */
  allRawModels: string[];
  /** 是否存在多个按推理等级拆开的变体 */
  isGrouped: boolean;
}

const EFFORT_SUFFIX_RE = /^(.*?)\s*\((low|medium|high|xhigh|max)\)\s*$/i;
const DEFAULT_EFFORT_ORDER: VariantEffort[] = [
  "medium",
  "high",
  "low",
  "xhigh",
  "max",
];

export function parseEffortSuffix(
  modelName: string | null | undefined,
): { baseName: string; effort: VariantEffort } | null {
  if (!modelName) return null;
  const match = modelName.trim().match(EFFORT_SUFFIX_RE);
  if (!match) return null;
  const baseName = match[1].trim();
  const effort = match[2].toLowerCase() as VariantEffort;
  if (!baseName) return null;
  return { baseName, effort };
}

/**
 * 将类似 `Gemini Neon (Low)` / `Gemini Neon (Medium)` / `Gemini Neon (High)` 的
 * 原生变体模型按基础模型聚合，保持目录顺序。
 * 仅当启用（如 `antigravity`）且同一基础模型至少存在 2 个档位变体时合并，
 * 避免误伤单条无兄弟变体或其他引擎的模型名。
 */
export function groupVariantModels(
  models: string[],
  enableGrouping: boolean,
): GroupedModelEntry[] {
  const unique = Array.from(
    new Set(models.map((m) => m.trim()).filter(Boolean)),
  );
  if (!enableGrouping) {
    return unique.map((raw) => ({
      baseName: raw,
      variants: {},
      rawModel: raw,
      allRawModels: [raw],
      isGrouped: false,
    }));
  }

  const counts = new Map<string, number>();
  for (const raw of unique) {
    const parsed = parseEffortSuffix(raw);
    if (parsed) {
      counts.set(parsed.baseName, (counts.get(parsed.baseName) ?? 0) + 1);
    }
  }

  const grouped = new Map<string, GroupedModelEntry>();
  const result: GroupedModelEntry[] = [];

  for (const raw of unique) {
    const parsed = parseEffortSuffix(raw);
    if (parsed && (counts.get(parsed.baseName) ?? 0) >= 2) {
      let entry = grouped.get(parsed.baseName);
      if (!entry) {
        entry = {
          baseName: parsed.baseName,
          variants: {},
          allRawModels: [],
          isGrouped: true,
        };
        grouped.set(parsed.baseName, entry);
        result.push(entry);
      }
      entry.variants[parsed.effort] = raw;
      entry.allRawModels.push(raw);
    } else {
      result.push({
        baseName: raw,
        variants: {},
        rawModel: raw,
        allRawModels: [raw],
        isGrouped: false,
      });
    }
  }

  return result;
}

export function findGroupedEntryForModel(
  entries: GroupedModelEntry[],
  modelName: string | null | undefined,
): GroupedModelEntry | null {
  if (!modelName) return null;
  const trimmed = modelName.trim();
  if (!trimmed) return null;
  return entries.find((entry) => entry.allRawModels.includes(trimmed)) ?? null;
}

export function pickVariantModel(
  entry: GroupedModelEntry,
  preferredEffort: string | null | undefined,
): string {
  if (!entry.isGrouped) {
    return entry.rawModel ?? entry.allRawModels[0] ?? entry.baseName;
  }
  const normalized = preferredEffort?.trim().toLowerCase() as
    | VariantEffort
    | undefined;
  if (normalized && entry.variants[normalized]) {
    return entry.variants[normalized]!;
  }
  if (normalized === "max" && entry.variants.xhigh) {
    return entry.variants.xhigh;
  }
  if (normalized === "xhigh" && entry.variants.max) {
    return entry.variants.max;
  }
  for (const effort of DEFAULT_EFFORT_ORDER) {
    if (entry.variants[effort]) {
      return entry.variants[effort]!;
    }
  }
  return entry.allRawModels[0] ?? entry.baseName;
}
