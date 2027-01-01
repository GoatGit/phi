import { forwardRef, type ReactNode } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";

export type PhiIconProps = LucideProps;

/**
 * Phi 专属「φ 精密仪（Caliper + 信号点）」图标原语。
 *
 * 视觉签名：
 * - 统一 24×24 viewBox、圆头圆角收笔（默认 `strokeWidth=1.85`）
 * - 适度断口的建筑感几何线框
 * - 唯一一枚信号圆点/校验笔触：默认随文字同色保持克制（`currentColor`），
 *   仅在激活/选中/悬停时由 `src/index.css` 点亮为琥珀橙 `var(--action-bg)`。
 *
 * 使用 `forwardRef` 并兼容 `LucideIcon`，可直接全量替换 `lucide-react` 导入。
 */
function createPhiIcon(
  name: string,
  paths: ReactNode,
  defaultStrokeWidth = 1.85,
): LucideIcon {
  const PhiIcon = forwardRef<SVGSVGElement, PhiIconProps>(function PhiIcon(
    {
      size,
      width,
      height,
      strokeWidth = defaultStrokeWidth,
      className,
      "aria-hidden": ariaHidden = true,
      absoluteStrokeWidth: _abs,
      ...rest
    },
    ref,
  ) {
    const dim = size ?? undefined;
    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={width ?? dim ?? 24}
        height={height ?? dim ?? 24}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={ariaHidden}
        data-phi-icon={name}
        className={className}
        {...rest}
      >
        {paths}
      </svg>
    );
  });
  PhiIcon.displayName = `Phi${name}`;
  return PhiIcon;
}

const dot = (cx: number, cy: number, r = 2.15) => (
  <circle
    cx={cx}
    cy={cy}
    r={r}
    fill="currentColor"
    stroke="none"
    data-phi-signal="true"
  />
);

const sigStroke = {
  stroke: "currentColor",
  "data-phi-signal-stroke": "true",
} as const;

// ── 导航与核心模块 ──────────────────────────────────────────────────────────

/** 网关路由（双轨分流 + 信号出口） */
export const PhiRoute = createPhiIcon(
  "Route",
  <>
    <path d="M5 17V9a4 4 0 0 1 4-4h2" />
    <path d="M19 7v8a4 4 0 0 1-4 4h-2" />
    <path d="M5 17h4" />
    <circle cx="5" cy="17.5" r="2" />
    {dot(19, 6.5, 2.5)}
  </>,
);

/** 插件中心（圆角模块阵列 + 信号焦点块） */
export const PhiBlocks = createPhiIcon(
  "Blocks",
  <>
    <rect x="3.5" y="3.5" width="7" height="7" rx="2.2" />
    <rect x="13.5" y="13.5" width="7" height="7" rx="2.2" />
    <path d="M7 13.5v7M3.5 17h7" />
    {dot(17, 7, 3.1)}
  </>,
);

/** 工具箱（圆角提手箱 + 信号锁扣） */
export const PhiToolCase = createPhiIcon(
  "ToolCase",
  <>
    <path d="M17 8H6a3 3 0 0 0-3 3v6a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-5" />
    <path d="M8.5 8V6a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v2" />
    <path d="M3 13h10" />
    {dot(17.5, 13, 2.2)}
  </>,
);

/** 设置（双精密滑轨 + 信号旋钮） */
export const PhiSettings = createPhiIcon(
  "Settings",
  <>
    <path d="M4 7.5h6M14 7.5h6M4 16.5h10M18 16.5h2" />
    <circle cx="16" cy="16.5" r="2.2" />
    {dot(12, 7.5, 2.5)}
  </>,
);

/** 精调滑杆 */
export const PhiSlidersHorizontal = createPhiIcon(
  "SlidersHorizontal",
  <>
    <path d="M4 6h5M13 6h7M4 12h11M19 12h1M4 18h3M11 18h9" />
    <circle cx="11" cy="6" r="2" />
    {dot(17, 12, 2.2)}
    <circle cx="9" cy="18" r="2" />
  </>,
);

/** 首页 */
export const PhiHome = createPhiIcon(
  "Home",
  <>
    <path d="M4 10.5 12 4l8 6.5V18a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 18Z" />
    <path d="M9.5 20.5v-5a2.5 2.5 0 0 1 5 0v5" />
    {dot(12, 10, 1.8)}
  </>,
);

// ── Bots / 群组 / 对话 ─────────────────────────────────────────────────────

/** Bot 智能体（断口圆角面罩 + 信号天线） */
export const PhiBot = createPhiIcon(
  "Bot",
  <>
    <path d="M6 19h12a3 3 0 0 0 3-3V9a3 3 0 0 0-3-3H9" />
    <path d="M6 19a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3" />
    <path d="M9.5 12v1.5M14.5 12v1.5" />
    {dot(12, 3.2, 2)}
  </>,
);

/** 群组（主次双人轮廓 + 信号徽点） */
export const PhiUsers = createPhiIcon(
  "Users",
  <>
    <circle cx="9.25" cy="8.5" r="3" />
    <path d="M3.5 19a5.75 5.75 0 0 1 11.5 0" />
    <path d="M17.5 14a4.2 4.2 0 0 1 3 4" />
    {dot(16.75, 9, 2.25)}
  </>,
);

/** 单人用户 */
export const PhiUser = createPhiIcon(
  "User",
  <>
    <path d="M4.5 19.5a7.5 7.5 0 0 1 15 0" />
    <circle cx="12" cy="8" r="3.6" />
    {dot(12, 8, 1.1)}
  </>,
);

/** Lead 群主（圆顶王冠 + 顶点信号珠） */
export const PhiCrown = createPhiIcon(
  "Crown",
  <>
    <path d="M4.5 17.5 3.6 9l4.6 3.5L12 7l3.8 5.5L20.4 9l-.9 8.5a2 2 0 0 1-2 1.75h-11a2 2 0 0 1-2-1.75Z" />
    {dot(12, 4.4, 2)}
  </>,
);

/** 话题（对话气泡 + 信号点） */
export const PhiTopic = createPhiIcon(
  "MessageSquarePlus",
  <>
    <path d="M4 13V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H9l-5 4Z" />
    <path d="M8.5 10h4" />
    {dot(15.7, 10, 2.1)}
  </>,
);

/** 消息气泡 */
export const PhiMessageSquare = createPhiIcon(
  "MessageSquare",
  <>
    <path d="M4 13V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H9l-5 4Z" />
    {dot(15.5, 10, 1.8)}
  </>,
);

/** 多会话气泡 */
export const PhiMessagesSquare = createPhiIcon(
  "MessagesSquare",
  <>
    <path d="M3.5 12V6.5a2.5 2.5 0 0 1 2.5-2.5h8a2.5 2.5 0 0 1 2.5 2.5v4.5a2.5 2.5 0 0 1-2.5 2.5H7.5L3.5 16.5Z" />
    <path d="M20.5 9.5v6a2.5 2.5 0 0 1-2.5 2.5h-4l3.5 2.5V18" />
    {dot(10, 8.75, 1.7)}
  </>,
);

/** 同题竞跑 Arena */
export const PhiArena = createPhiIcon(
  "Swords",
  <>
    <rect x="3.5" y="4.5" width="6.5" height="15" rx="2" />
    <rect x="14" y="4.5" width="6.5" height="15" rx="2" />
    {dot(12, 12, 2)}
  </>,
);

/** 自动接力 Relay */
export const PhiRelay = createPhiIcon(
  "Workflow",
  <>
    <circle cx="6" cy="12" r="2.3" />
    <circle cx="18" cy="7" r="2.2" />
    <path d="M8.2 11.1 15.8 7.9" />
    <path d="M8.2 12.9l7.2 3.3" />
    {dot(18, 17, 2.4)}
  </>,
);

/** @ 点名 */
export const PhiAtSign = createPhiIcon(
  "AtSign",
  <>
    <path d="M16 12v1a2.25 2.25 0 0 0 4.5 0v-1A8.5 8.5 0 1 0 17 18.8" />
    {dot(12, 12, 2.8)}
  </>,
);

/** 记忆书页 */
export const PhiBookOpen = createPhiIcon(
  "BookOpen",
  <>
    <path d="M3.5 6.5A2.5 2.5 0 0 1 6 4h6v15H6a2.5 2.5 0 0 0-2.5 1Z" />
    <path d="M20.5 11v9a2.5 2.5 0 0 0-2.5-1H12V4h2.5" />
    {dot(18.5, 5.5, 2.2)}
  </>,
);

/** 发送 */
export const PhiSend = createPhiIcon(
  "Send",
  <>
    <path d="m4.5 11.5 15-6.5-6.5 15-2.3-6.2Z" />
    {dot(19.5, 5, 1.9)}
  </>,
);

// ── 工作区 / 终端 / Git / 看板 ──────────────────────────────────────────────

/** 工作区（断口文件夹 + 信号点） */
export const PhiFolder = createPhiIcon(
  "Folder",
  <>
    <path d="M3 16V7a2.5 2.5 0 0 1 2.5-2.5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 9.5V16a3 3 0 0 1-3 3H6" />
    <path d="M3 11h10" />
    {dot(17.2, 13.4, 2.1)}
  </>,
);

/** 展开工作区 */
export const PhiFolderOpen = createPhiIcon(
  "FolderOpen",
  <>
    <path d="M3 17V7a2.5 2.5 0 0 1 2.5-2.5H9l2 2.5h6.5a2.5 2.5 0 0 1 2.5 2.5v1" />
    <path d="M3 18l2.2-6a2 2 0 0 1 1.9-1.3h12.6a1.5 1.5 0 0 1 1.4 2l-1.9 5a2 2 0 0 1-1.9 1.3H5" />
    {dot(19.5, 5.5, 1.9)}
  </>,
);

/** 新建工作区 */
export const PhiFolderPlus = createPhiIcon(
  "FolderPlus",
  <>
    <path d="M3 16V7a2.5 2.5 0 0 1 2.5-2.5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 9.5V12" />
    <path d="M18 15v5M15.5 17.5h5" {...sigStroke} />
    <path d="M3 16a3 3 0 0 0 3 3h6" />
  </>,
);

/** Git 工作区 */
export const PhiFolderGit = createPhiIcon(
  "FolderGit2",
  <>
    <path d="M3 16V7a2.5 2.5 0 0 1 2.5-2.5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 9.5V16a3 3 0 0 1-3 3H6" />
    <circle cx="9.5" cy="14" r="1.6" />
    <path d="M11.1 14h2.5" />
    {dot(15.5, 14, 1.9)}
  </>,
);

/** 托管终端 */
export const PhiTerminal = createPhiIcon(
  "Terminal",
  <>
    <path d="M14 4H6.5A3 3 0 0 0 3.5 7v10a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6" />
    <path d="m7.5 10 3.2 2.5L7.5 15" />
    <path d="M12.5 15.2h3.5" />
    {dot(19, 5.5, 2.3)}
  </>,
);

/** 任务看板 */
export const PhiSquareKanban = createPhiIcon(
  "SquareKanban",
  <>
    <rect x="3.5" y="4.5" width="4.5" height="10" rx="1.4" />
    <rect x="16" y="4.5" width="4.5" height="7" rx="1.4" />
    <path d="M10 19.5h4a1.5 1.5 0 0 0 1.5-1.5V6" />
    {dot(12, 16, 2.1)}
  </>,
);

/** Git 分支 */
export const PhiGitBranch = createPhiIcon(
  "GitBranch",
  <>
    <circle cx="6.5" cy="6" r="2.2" />
    <circle cx="6.5" cy="18" r="2.2" />
    <path d="M6.5 8.2v7.6" />
    <path d="M17.5 8.2A6 6 0 0 1 11.5 14H8.7" />
    {dot(17.5, 6, 2.3)}
  </>,
);

/** Git 合并 */
export const PhiGitMerge = createPhiIcon(
  "GitMerge",
  <>
    <circle cx="6.5" cy="6" r="2.2" />
    <circle cx="6.5" cy="18" r="2.2" />
    <path d="M6.5 8.2v7.6" />
    <path d="M6.5 8.5a7.5 7.5 0 0 0 7.5 7.5h1.3" />
    {dot(17.5, 16, 2.3)}
  </>,
);

/** Git PR */
export const PhiPullRequest = createPhiIcon(
  "GitPullRequest",
  <>
    <circle cx="6.5" cy="6.5" r="2.2" />
    <circle cx="6.5" cy="17.5" r="2.2" />
    <path d="M6.5 8.7v6.6" />
    <path d="M17.5 15.3V10a3.5 3.5 0 0 0-3.5-3.5h-2.5" />
    {dot(17.5, 17.5, 2.4)}
  </>,
);

/** 审阅队列 */
export const PhiReview = createPhiIcon(
  "FilePenLine",
  <>
    <path d="M13 4H7a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-5" />
    <path d="M8 10h5M8 14h3" />
    <path d="m14.2 6.8 2 2 4-4" strokeWidth="2.1" {...sigStroke} />
  </>,
);

/** 文件文本 */
export const PhiFileText = createPhiIcon(
  "FileText",
  <>
    <path d="M14 3.5H7A2.5 2.5 0 0 0 4.5 6v12A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5V9" />
    <path d="M8.5 11.5h7M8.5 15.5h4.5" />
    {dot(17.5, 5.5, 2)}
  </>,
);

// ── 系统 / 基础设施 / 连接器 ──────────────────────────────────────────────

/** 密钥 */
export const PhiKeyRound = createPhiIcon(
  "KeyRound",
  <>
    <circle cx="8" cy="15" r="4" />
    <path d="m11 12 8.5-8.5" />
    <path d="m16.5 6.5 2.5 2.5" />
    {dot(8, 15, 1.4)}
  </>,
);

/** 安全护盾 */
export const PhiShieldCheck = createPhiIcon(
  "ShieldCheck",
  <>
    <path d="M12 3.5 5 6.5v5c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9v-5Z" />
    <path d="m9 12 2.2 2.2 4.3-4.3" {...sigStroke} />
  </>,
);

/** 数据库 */
export const PhiDatabase = createPhiIcon(
  "Database",
  <>
    <ellipse cx="12" cy="6" rx="7.5" ry="2.8" />
    <path d="M4.5 6v12c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8V6" />
    <path d="M4.5 12c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8" />
    {dot(16.5, 12, 1.5)}
  </>,
);

/** 地球 / 全局 */
export const PhiGlobe = createPhiIcon(
  "Globe",
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17M12 3.5c2.5 2.7 3.8 5.5 3.8 8.5S14.5 17.8 12 20.5" />
    {dot(7.5, 8.2, 1.7)}
  </>,
);

/** 连接器 / 插头 */
export const PhiPlug = createPhiIcon(
  "Plug",
  <>
    <path d="M9 3.5V8M15 3.5V8" />
    <path d="M6.5 8h11v3a5.5 5.5 0 0 1-11 0Z" />
    <path d="M12 16.5v4" />
    {dot(12, 11.5, 1.7)}
  </>,
);

/** 叠加层 */
export const PhiLayers = createPhiIcon(
  "Layers",
  <>
    <path d="m12 4 8.5 4.2L12 12.4 3.5 8.2Z" />
    <path d="m3.5 12.5 8.5 4.2 8.5-4.2" />
    <path d="m3.5 16.8 8.5 4.2 8.5-4.2" />
    {dot(12, 8.2, 1.6)}
  </>,
);

/** 服务器 */
export const PhiServer = createPhiIcon(
  "Server",
  <>
    <rect x="3.5" y="4.5" width="17" height="6.5" rx="2" />
    <rect x="3.5" y="13.5" width="17" height="6.5" rx="2" />
    {dot(7.5, 7.75, 1.5)}
    <circle cx="7.5" cy="16.75" r="1.3" fill="currentColor" stroke="none" />
  </>,
);

/** 统计柱图 */
export const PhiChartColumn = createPhiIcon(
  "ChartColumn",
  <>
    <path d="M4.5 19.5h15" />
    <path d="M7.5 16v-4.5M12 16V9M16.5 16v-7" />
    {dot(16.5, 5.5, 1.8)}
  </>,
);

/** 历史记录 */
export const PhiHistory = createPhiIcon(
  "History",
  <>
    <path d="M4.2 12a7.8 7.8 0 1 0 2.3-5.5L4 9" />
    <path d="M4 4.5V9h4.5" />
    <path d="M12 8v4l2.8 1.8" />
    {dot(12, 12, 1.4)}
  </>,
);

/** 闪电 / 快速 */
export const PhiZap = createPhiIcon(
  "Zap",
  <>
    <path d="M13 3.5 5 13h6l-1 7.5 8.5-10H13Z" />
    {dot(13, 3.5, 1.4)}
  </>,
);

/** 能力 / 新特性 / 技能（φ 切环 + 信号点，替代通用四角星） */
export const PhiSparkles = createPhiIcon(
  "Sparkles",
  <>
    <path d="M11.5 6.6a5.5 5.5 0 1 0 4.3 4" />
    <path d="M10.5 3.8v16.4" />
    {dot(17.4, 5.9, 2.15)}
  </>,
);

// ── 高频通用动作 ───────────────────────────────────────────────────────────

/** 新建加号 */
export const PhiPlus = createPhiIcon(
  "Plus",
  <>
    <path d="M12 5v4M12 15v4M5 12h4M15 12h4" />
    {dot(12, 12, 1.8)}
  </>,
);

/** 搜索 */
export const PhiSearch = createPhiIcon(
  "Search",
  <>
    <circle cx="10.75" cy="10.75" r="6.25" />
    <path d="m15.5 15.5 4.2 4.2" />
    {dot(10.75, 10.75, 1.6)}
  </>,
);

/** 编辑 / 重命名 */
export const PhiPencil = createPhiIcon(
  "Pencil",
  <>
    <path d="M15.5 4.5 19.5 8.5 8.5 19.5H4.5v-4Z" />
    <path d="M13.5 6.5 17.5 10.5" />
    {dot(19.5, 4.5, 1.5)}
  </>,
);

/** 复制 */
export const PhiCopy = createPhiIcon(
  "Copy",
  <>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
    <path d="M15.5 8.5V6a2.5 2.5 0 0 0-2.5-2.5H6A2.5 2.5 0 0 0 3.5 6v7A2.5 2.5 0 0 0 6 15.5h2.5" />
    {dot(14, 14, 1.5)}
  </>,
);

/** 保存 */
export const PhiSave = createPhiIcon(
  "Save",
  <>
    <path d="M17.5 20.5h-11A2.5 2.5 0 0 1 4 18V6a2.5 2.5 0 0 1 2.5-2.5H16l4 4V18a2.5 2.5 0 0 1-2.5 2.5Z" />
    <path d="M8.5 20.5v-6h7v6" />
    {dot(12, 7.5, 1.7)}
  </>,
);

/** 删除 */
export const PhiTrash2 = createPhiIcon(
  "Trash2",
  <>
    <path d="M4.5 7h15M9.5 7V4.5h5V7" />
    <path d="M7 7l1 12a2 2 0 0 0 2 1.8h4a2 2 0 0 0 2-1.8L17 7" />
    <path d="M10.5 11.5v5M13.5 11.5v5" />
  </>,
);

/** 刷新 */
export const PhiRefreshCw = createPhiIcon(
  "RefreshCw",
  <>
    <path d="M19.5 11A7.5 7.5 0 0 0 6.5 6.8L4 9" />
    <path d="M4 4.5V9h4.5" />
    <path d="M4.5 13A7.5 7.5 0 0 0 17.5 17.2L20 15" />
    <path d="M20 19.5V15h-4.5" />
    {dot(12, 12, 1.4)}
  </>,
);

/** 面板 / 布局网格 */
export const PhiLayoutGrid = createPhiIcon(
  "LayoutGrid",
  <>
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.8" />
    <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.8" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.8" />
    {dot(16.75, 7.25, 2.8)}
  </>,
);

/** 勾选清单 */
export const PhiListChecks = createPhiIcon(
  "ListChecks",
  <>
    <path d="M11 6.5h9M11 12h9M11 17.5h9" />
    <path d="m4 6.5 1.8 1.8L8.5 5.2" {...sigStroke} />
    <path d="m4 12 1.8 1.8 2.7-3.1" />
    <path d="m4 17.5 1.8 1.8 2.7-3.1" />
  </>,
);

/** 时钟 */
export const PhiClock = createPhiIcon(
  "Clock",
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5v4.5l3 2" />
    {dot(12, 12, 1.4)}
  </>,
);

/** 日历 */
export const PhiCalendar = createPhiIcon(
  "Calendar",
  <>
    <rect x="3.5" y="5.5" width="17" height="15" rx="3" />
    <path d="M8 3.5v3M16 3.5v3M3.5 10h17" />
    {dot(15.5, 14.5, 1.9)}
  </>,
);

/** 警告三角 */
export const PhiAlertTriangle = createPhiIcon(
  "AlertTriangle",
  <>
    <path d="M10.4 4.5 3.6 17a1.8 1.8 0 0 0 1.6 2.7h13.6a1.8 1.8 0 0 0 1.6-2.7L13.6 4.5a1.8 1.8 0 0 0-3.2 0Z" />
    <path d="M12 9.5v4" />
    {dot(12, 16.5, 1.25)}
  </>,
);

/** 提示信息 */
export const PhiInfo = createPhiIcon(
  "Info",
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 11.5v5" />
    {dot(12, 8, 1.35)}
  </>,
);

/** 多端互联设备（桌面屏 + 移动端框 + 信号点） */
export const PhiMonitorSmartphone = createPhiIcon(
  "MonitorSmartphone",
  <>
    <path d="M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8" />
    <path d="M10 19v-3.96 3.15" />
    <path d="M7 19h5" />
    <rect x="16" y="12" width="6" height="9" rx="1.6" />
    {dot(19, 17.8, 1.1)}
  </>,
);

/** 笔记本设备 */
export const PhiLaptop = createPhiIcon(
  "Laptop",
  <>
    <path d="M4 16.5V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9.5" />
    <path d="M2.5 16.5h19l-1.2 2.5H3.7Z" />
    {dot(12, 10.8, 1.5)}
  </>,
);

/** 手机设备 */
export const PhiSmartphone = createPhiIcon(
  "Smartphone",
  <>
    <rect x="6.5" y="3" width="11" height="18" rx="2.6" />
    <path d="M10.5 6.5h3" />
    {dot(12, 17.5, 1.35)}
  </>,
);

/** 语音麦克风 */
export const PhiMic = createPhiIcon(
  "Mic",
  <>
    <rect x="9" y="3.5" width="6" height="10" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0" />
    <path d="M12 18v2.5M9 20.5h6" />
    {dot(12, 7.5, 1.25)}
  </>,
);

/** 电源 / 断开 */
export const PhiPower = createPhiIcon(
  "Power",
  <>
    <path d="M17.6 6.8a7.8 7.8 0 1 1-11.2 0" />
    <path d="M12 3.5v6.5" />
    {dot(12, 13.5, 1.35)}
  </>,
);

/** 在线连接信号 */
export const PhiWifi = createPhiIcon(
  "Wifi",
  <>
    <path d="M4 9.2a11.8 11.8 0 0 1 16 0" />
    <path d="M7.3 12.8a7.2 7.2 0 0 1 9.4 0" />
    <path d="M10.4 16.2a2.6 2.6 0 0 1 3.2 0" />
    {dot(12, 19, 1.5)}
  </>,
);

/** 待办规则列表 */
export const PhiListTodo = createPhiIcon(
  "ListTodo",
  <>
    <rect x="3.5" y="5" width="5" height="5" rx="1.4" />
    <path d="M12 7.5h8.5" />
    <path d="m3.8 16.2 1.6 1.6 3.1-3.1" />
    <path d="M12 16.5h8.5" />
    {dot(6, 7.5, 1.1)}
  </>,
);

/** 信号触发 */
export const PhiRadio = createPhiIcon(
  "Radio",
  <>
    <path d="M5.6 18.4a9 9 0 0 1 0-12.8" />
    <path d="M18.4 5.6a9 9 0 0 1 0 12.8" />
    <path d="M8.5 15.5a5 5 0 0 1 0-7" />
    <path d="M15.5 8.5a5 5 0 0 1 0 7" />
    {dot(12, 12, 2.0)}
  </>,
);

/** 金手指（点选触点 + 星芒刻度 + 信号点） */
export const PhiGoldenFinger = createPhiIcon(
  "GoldenFinger",
  <>
    <path d="M10.5 10.5V7.2a1.6 1.6 0 0 1 3.2 0v5.1" />
    <path d="M13.7 11.4a1.5 1.5 0 0 1 2.9.5v1.1a1.5 1.5 0 0 1 2.6 1v2.6a4.8 4.8 0 0 1-4.8 4.8h-2.5a4.5 4.5 0 0 1-3.4-1.6l-2.7-3.2a1.5 1.5 0 0 1 2.1-2.1l2.6 2.1V10.5" />
    <path d="M7.2 4.8 8.6 6" {...sigStroke} />
    <path d="M17 4.8 15.6 6" {...sigStroke} />
    <path d="M12.1 2.2v1.5" {...sigStroke} />
    {dot(12.1, 5.6, 1.55)}
  </>,
);
