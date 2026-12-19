import { cn } from "@/lib/utils";

interface BotAvatarSpec {
  bg1: string;
  bg2: string;
  accent: string;
  top: string;
  face: string;
}

function makeBotSvg(spec: BotAvatarSpec): string {
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">`,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0%" stop-color="${spec.bg1}"/><stop offset="100%" stop-color="${spec.bg2}"/>`,
    `</linearGradient></defs>`,
    `<rect width="64" height="64" fill="url(#g)"/>`,
    spec.top,
    `<rect x="12" y="21" width="40" height="30" rx="12" fill="#FFFFFF" fill-opacity="0.96"/>`,
    `<rect x="8" y="30" width="4.5" height="11" rx="2.25" fill="#FFFFFF" fill-opacity="0.82"/>`,
    `<rect x="51.5" y="30" width="4.5" height="11" rx="2.25" fill="#FFFFFF" fill-opacity="0.82"/>`,
    spec.face,
    `</svg>`,
  ].join("");
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * 16 套极简卡通 Bot 矢量头像（键名固定为 `avatar-01`…`avatar-16`，保持后端与历史配置完全兼容）。
 */
const BOT_AVATAR_SPECS: readonly BotAvatarSpec[] = [
  // avatar-01: 经典天线微笑 Bot（晴空蓝）
  {
    bg1: "#5B9DFF",
    bg2: "#3B6EF5",
    accent: "#3B6EF5",
    top: `<line x1="32" y1="21" x2="32" y2="12" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round"/><circle cx="32" cy="10" r="3.6" fill="#FFFFFF"/>`,
    face: `<circle cx="24.5" cy="34.5" r="3.2" fill="#1C2230"/><circle cx="39.5" cy="34.5" r="3.2" fill="#1C2230"/><path d="M26 42c2 2.4 10 2.4 12 0" stroke="#1C2230" stroke-width="2.6" stroke-linecap="round"/>`,
  },
  // avatar-02: 赛博护目镜 Bot（薄荷青）
  {
    bg1: "#34D399",
    bg2: "#0D9488",
    accent: "#0D9488",
    top: `<rect x="26" y="15" width="12" height="5" rx="2.5" fill="#FFFFFF" fill-opacity="0.88"/>`,
    face: `<rect x="18" y="29" width="28" height="12" rx="6" fill="#1C2230"/><circle cx="25.5" cy="35" r="2.6" fill="#5EEAD4"/><circle cx="38.5" cy="35" r="2.6" fill="#5EEAD4"/>`,
  },
  // avatar-03: 俏皮眨眼 Bot（珊瑚橘）
  {
    bg1: "#FB923C",
    bg2: "#EA580C",
    accent: "#EA580C",
    top: `<path d="M32 21l-3-6h6l-3-6" stroke="#FFFFFF" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>`,
    face: `<circle cx="24" cy="34.5" r="3.2" fill="#1C2230"/><path d="M36 35c1.8-2.4 4.8-2.4 6.6 0" stroke="#1C2230" stroke-width="2.8" stroke-linecap="round"/><path d="M27 42.5c1.8 2 8.2 2 10 0" stroke="#1C2230" stroke-width="2.6" stroke-linecap="round"/>`,
  },
  // avatar-04: 猫耳软萌 Bot（薰衣草紫）
  {
    bg1: "#A78BFA",
    bg2: "#7C3AED",
    accent: "#7C3AED",
    top: `<path d="M16 24l4-10 8 8" fill="#FFFFFF" fill-opacity="0.95"/><path d="M48 24l-4-10-8 8" fill="#FFFFFF" fill-opacity="0.95"/>`,
    face: `<path d="M21 35c1.6-2.5 4.8-2.5 6.4 0" stroke="#1C2230" stroke-width="2.8" stroke-linecap="round"/><path d="M36.6 35c1.6-2.5 4.8-2.5 6.4 0" stroke="#1C2230" stroke-width="2.8" stroke-linecap="round"/><circle cx="32" cy="40.5" r="2" fill="#F472B6"/>`,
  },
  // avatar-05: Lead 群主星冠 Bot（曜石琥珀金）
  {
    bg1: "#F59E0B",
    bg2: "#D97706",
    accent: "#F59E0B",
    top: `<path d="M22 19l3-8 7 5 7-5 3 8z" fill="#FEF3C7"/>`,
    face: `<rect x="18.5" y="29" width="27" height="12.5" rx="6.25" fill="#1C2230"/><circle cx="26" cy="35.2" r="2.8" fill="#FCD34D"/><circle cx="38" cy="35.2" r="2.8" fill="#FCD34D"/><path d="M29 45h6" stroke="#1C2230" stroke-width="2.4" stroke-linecap="round"/>`,
  },
  // avatar-06: 单眼镜头探索 Bot（海蓝青）
  {
    bg1: "#38BDF8",
    bg2: "#0284C7",
    accent: "#0284C7",
    top: `<path d="M25 21a7 7 0 0 1 14 0" fill="#FFFFFF" fill-opacity="0.86"/>`,
    face: `<circle cx="32" cy="35.5" r="7.5" fill="#1C2230"/><circle cx="32" cy="35.5" r="4" fill="#38BDF8"/><circle cx="34" cy="33.5" r="1.4" fill="#FFFFFF"/>`,
  },
  // avatar-07: 眼镜学者 Bot（靛蓝紫）
  {
    bg1: "#818CF8",
    bg2: "#4F46E5",
    accent: "#4F46E5",
    top: `<line x1="25" y1="21" x2="22" y2="13" stroke="#FFFFFF" stroke-width="2.6" stroke-linecap="round"/><line x1="39" y1="21" x2="42" y2="13" stroke="#FFFFFF" stroke-width="2.6" stroke-linecap="round"/>`,
    face: `<rect x="18" y="30" width="11" height="9" rx="3" stroke="#1C2230" stroke-width="2.4"/><rect x="35" y="30" width="11" height="9" rx="3" stroke="#1C2230" stroke-width="2.4"/><line x1="29" y1="34.5" x2="35" y2="34.5" stroke="#1C2230" stroke-width="2.4"/><circle cx="23.5" cy="34.5" r="1.8" fill="#1C2230"/><circle cx="40.5" cy="34.5" r="1.8" fill="#1C2230"/>`,
  },
  // avatar-08: 耳机律动 Bot（玫瑰粉）
  {
    bg1: "#FB7185",
    bg2: "#E11D48",
    accent: "#E11D48",
    top: `<path d="M13 31C13 18 21 11 32 11s19 7 19 20" stroke="#FFFFFF" stroke-width="3.6" stroke-linecap="round"/>`,
    face: `<rect x="20" y="32" width="6.5" height="6.5" rx="2" fill="#1C2230"/><rect x="37.5" y="32" width="6.5" height="6.5" rx="2" fill="#1C2230"/><path d="M27 43h10" stroke="#1C2230" stroke-width="2.6" stroke-linecap="round"/>`,
  },
  // avatar-09: 星眸调研员 Bot（暖阳橙粉）
  {
    bg1: "#F472B6",
    bg2: "#DB2777",
    accent: "#DB2777",
    top: `<circle cx="24" cy="14" r="3" fill="#FFFFFF"/><circle cx="40" cy="14" r="3" fill="#FFFFFF"/><line x1="25" y1="21" x2="24" y2="16.5" stroke="#FFFFFF" stroke-width="2.4"/><line x1="39" y1="21" x2="40" y2="16.5" stroke="#FFFFFF" stroke-width="2.4"/>`,
    face: `<path d="M24.5 30.5l1.1 2.7 2.7 1.1-2.7 1.1-1.1 2.7-1.1-2.7-2.7-1.1 2.7-1.1z" fill="#1C2230"/><path d="M39.5 30.5l1.1 2.7 2.7 1.1-2.7 1.1-1.1 2.7-1.1-2.7-2.7-1.1 2.7-1.1z" fill="#1C2230"/><path d="M28 43c1.6 1.8 6.4 1.8 8 0" stroke="#1C2230" stroke-width="2.4" stroke-linecap="round"/>`,
  },
  // avatar-10: 嫩芽禅意 Bot（森系翠绿）
  {
    bg1: "#4ADE80",
    bg2: "#16A34A",
    accent: "#16A34A",
    top: `<path d="M32 21v-8" stroke="#FFFFFF" stroke-width="2.8" stroke-linecap="round"/><path d="M32 14c0-4 4-6 8-5-1 4-4 6-8 5z" fill="#DCFCE7"/>`,
    face: `<path d="M21 35.5c1.8 2 4.8 2 6.6 0" stroke="#1C2230" stroke-width="2.8" stroke-linecap="round"/><path d="M36.4 35.5c1.8 2 4.8 2 6.6 0" stroke="#1C2230" stroke-width="2.8" stroke-linecap="round"/><circle cx="19.5" cy="40" r="2.2" fill="#86EFAC"/><circle cx="44.5" cy="40" r="2.2" fill="#86EFAC"/>`,
  },
  // avatar-11: 像素方块 Bot（电光青蓝）
  {
    bg1: "#22D3EE",
    bg2: "#0891B2",
    accent: "#0891B2",
    top: `<rect x="29" y="11" width="6" height="6" rx="1.5" fill="#FFFFFF"/><line x1="32" y1="21" x2="32" y2="17" stroke="#FFFFFF" stroke-width="2.8"/>`,
    face: `<rect x="21" y="31" width="5.5" height="7" rx="1.5" fill="#1C2230"/><rect x="37.5" y="31" width="5.5" height="7" rx="1.5" fill="#1C2230"/><rect x="27" y="42" width="10" height="3" rx="1.5" fill="#1C2230"/>`,
  },
  // avatar-12: 宇航圆罩 Bot（星夜蓝紫）
  {
    bg1: "#6366F1",
    bg2: "#3730A3",
    accent: "#6366F1",
    top: `<circle cx="32" cy="14" r="3" fill="#E0E7FF"/>`,
    face: `<rect x="17" y="27.5" width="30" height="16" rx="8" fill="#1E1B4B"/><circle cx="26" cy="35.5" r="2.6" fill="#FFFFFF"/><circle cx="38" cy="35.5" r="2.6" fill="#FFFFFF"/><circle cx="22" cy="39" r="1.6" fill="#F472B6" fill-opacity="0.8"/><circle cx="42" cy="39" r="1.6" fill="#F472B6" fill-opacity="0.8"/>`,
  },
  // avatar-13: 极客工程 Bot（石墨钴蓝）
  {
    bg1: "#64748B",
    bg2: "#334155",
    accent: "#38BDF8",
    top: `<rect x="24" y="15" width="16" height="4.5" rx="2.25" fill="#38BDF8"/>`,
    face: `<path d="M20 32l7 2.5-7 2.5" stroke="#1C2230" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><line x1="35" y1="37" x2="43" y2="37" stroke="#1C2230" stroke-width="2.8" stroke-linecap="round"/>`,
  },
  // avatar-14: 兔耳敏捷 Bot（蜜桃橘红）
  {
    bg1: "#FCA5A5",
    bg2: "#EF4444",
    accent: "#EF4444",
    top: `<rect x="21" y="9" width="6" height="14" rx="3" fill="#FFFFFF" fill-opacity="0.94"/><rect x="37" y="9" width="6" height="14" rx="3" fill="#FFFFFF" fill-opacity="0.94"/>`,
    face: `<circle cx="25" cy="35" r="3.2" fill="#1C2230"/><circle cx="39" cy="35" r="3.2" fill="#1C2230"/><circle cx="26" cy="34" r="1" fill="#FFFFFF"/><circle cx="40" cy="34" r="1" fill="#FFFFFF"/><path d="M29 42.5c1.5 1.5 4.5 1.5 6 0" stroke="#1C2230" stroke-width="2.4" stroke-linecap="round"/>`,
  },
  // avatar-15: 光环守护 Bot（晴朗柠金）
  {
    bg1: "#FBBF24",
    bg2: "#EA580C",
    accent: "#F59E0B",
    top: `<ellipse cx="32" cy="13" rx="11" ry="3.2" stroke="#FEF3C7" stroke-width="2.8"/>`,
    face: `<circle cx="25" cy="35" r="3" fill="#1C2230"/><circle cx="39" cy="35" r="3" fill="#1C2230"/><path d="M26.5 42c2 2.2 9 2.2 11 0" stroke="#1C2230" stroke-width="2.5" stroke-linecap="round"/>`,
  },
  // avatar-16: 火箭冲锋 Bot（紫罗兰洋红）
  {
    bg1: "#C084FC",
    bg2: "#9333EA",
    accent: "#9333EA",
    top: `<path d="M32 9l6 12H26z" fill="#FFFFFF" fill-opacity="0.92"/>`,
    face: `<rect x="18" y="30" width="28" height="11" rx="5.5" fill="#1C2230"/><rect x="22" y="33.5" width="7" height="4" rx="2" fill="#E9D5FF"/><rect x="35" y="33.5" width="7" height="4" rx="2" fill="#E9D5FF"/>`,
  },
];

const AVATAR_SOURCES: readonly string[] = BOT_AVATAR_SPECS.map(makeBotSvg);

/**
 * Router 在头像体系里的固定身份。
 *
 * 它不是 `agents` 里的某一项，没有智能体 id，所以给一个不变的键：
 * 改名、重启之后还是同一张脸，看板那一行与工作室表头认的也是同一张。
 */
export const ROUTER_AVATAR_ID = "router";

/** 全部可选头像的键，顺序即下标。选择器与校验都以它为准。 */
export const AGENT_AVATAR_KEYS: readonly string[] = AVATAR_SOURCES.map(
  (_, index) => `avatar-${String(index + 1).padStart(2, "0")}`,
);

/** 一个键是不是这批头像里的一张。后端 `validate` 认的是同一组键。 */
export function isAgentAvatarKey(value: string): boolean {
  return AGENT_AVATAR_KEYS.includes(value);
}

/**
 * 用 FNV-1a 把 id 折进 16 个头像里。
 *
 * 没显式选过头像的 Bot 按这个哈希取脸：同一个 id 重启、改名后都还是同一张，
 * 也不依赖名字。
 */
export function resolveAgentAvatarIndex(agentId: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < agentId.length; index += 1) {
    hash ^= agentId.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return hash % AVATAR_SOURCES.length;
}

/** 按 id 派生出来的那一张，形如 `avatar-07`。 */
export function resolveAgentAvatarKey(agentId: string): string {
  const index = resolveAgentAvatarIndex(agentId);
  return AGENT_AVATAR_KEYS[index];
}

/**
 * 当前 Bot 使用哪张头像：显式选过的优先，否则按 id 派生。
 *
 * 认不出来的键（老设置、手改过的文件）退回哈希，不显示破图。
 */
export function agentAvatarKey(
  agentId: string,
  avatar?: string | null,
): string {
  return avatar && isAgentAvatarKey(avatar)
    ? avatar
    : resolveAgentAvatarKey(agentId);
}

/** 键 → 矢量头像 data URL。选择器里要逐张画出来，所以这里也开一个口子。 */
export function agentAvatarSource(key: string): string {
  const index = AGENT_AVATAR_KEYS.indexOf(key);
  return AVATAR_SOURCES[index >= 0 ? index : 0];
}

interface AgentAvatarProps {
  /** 稳定的身份：取自 Bot id，不取名字。 */
  agentId: string;
  /** 显式选过的头像键；空 = 按 id 派生。 */
  avatar?: string | null;
  /** 边长，默认 32；行头与卡片共用同一份素材。 */
  size?: number;
  className?: string;
}

/** 极简卡通圆角方形（Squircle）Bot 头像。 */
export function AgentAvatar({
  agentId,
  avatar,
  size = 32,
  className,
}: AgentAvatarProps) {
  const key = agentAvatarKey(agentId, avatar);
  return (
    <img
      src={agentAvatarSource(key)}
      className={cn(
        "shrink-0 border border-border bg-subtle object-cover",
        className,
        "rounded-[28%]",
      )}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      data-avatar-key={key}
    />
  );
}
