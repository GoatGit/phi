import { useState } from "react";
import { cn } from "@/lib/utils";

/**
 * 通用连接器官方 Logo 组件：
 * - 优先尝试已知官方品牌图标 / homepage 域名高清 favicon；
 * - 任何网络异常、离线或 404 都优雅回退为稳定配色的圆角首字徽章，绝不显示破图。
 */

const KNOWN_SIMPLE_ICON_SLUGS: Record<string, string> = {
  "connector-github": "github",
  github: "github",
  "connector-linear": "linear",
  linear: "linear",
  "connector-figma": "figma",
  figma: "figma",
  "connector-telegram": "telegram",
  telegram: "telegram",
  "connector-feishu": "lark",
  feishu: "lark",
  lark: "lark",
  "connector-dingtalk": "dingtalk",
  dingtalk: "dingtalk",
  "connector-slack": "slack",
  slack: "slack",
  "connector-notion": "notion",
  notion: "notion",
  "connector-google": "google",
  google: "google",
  gmail: "gmail",
  google_calendar: "googlecalendar",
  google_drive: "googledrive",
  google_docs: "googledocs",
  google_sheets: "googlesheets",
  "connector-postgres": "postgresql",
  postgres: "postgresql",
  postgresql: "postgresql",
  discord: "discord",
  jira: "jira",
  confluence: "confluence",
  airtable: "airtable",
  hubspot: "hubspot",
  salesforce: "salesforce",
  stripe: "stripe",
  shopify: "shopify",
  gitlab: "gitlab",
  bitbucket: "bitbucket",
  sentry: "sentry",
  vercel: "vercel",
  cloudflare: "cloudflare",
  supabase: "supabase",
  redis: "redis",
  mongodb: "mongodb",
  mysql: "mysql",
  trello: "trello",
  asana: "asana",
  dropbox: "dropbox",
  youtube: "youtube",
  reddit: "reddit",
  x: "x",
  twitter: "x",
  openai: "openai",
  anthropic: "anthropic",
  zendesk: "zendesk",
  intercom: "intercom",
  mailchimp: "mailchimp",
  twilio: "twilio",
};

const FALLBACK_COLORS = [
  "#2563EB",
  "#7C3AED",
  "#0D9488",
  "#EA580C",
  "#E11D48",
  "#059669",
  "#4F46E5",
  "#0284C7",
  "#9333EA",
  "#334155",
];

function stableFallbackColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
}

function extractHostname(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

const KNOWN_OFFICIAL_DOMAINS: Record<string, string> = {
  github: "github.com",
  linear: "linear.app",
  figma: "figma.com",
  telegram: "telegram.org",
  feishu: "feishu.cn",
  lark: "larksuite.com",
  dingtalk: "dingtalk.com",
  slack: "slack.com",
  notion: "notion.so",
  google: "google.com",
  gmail: "mail.google.com",
  google_calendar: "calendar.google.com",
  google_drive: "drive.google.com",
  google_docs: "docs.google.com",
  google_sheets: "sheets.google.com",
  postgres: "postgresql.org",
  postgresql: "postgresql.org",
};

function buildLogoCandidates(params: {
  id: string;
  homepageUrl?: string | null;
}): string[] {
  const candidates: string[] = [];
  const key = params.id.trim().toLowerCase();
  const baseKey = key.replace(/^connector-/, "");
  const slug = KNOWN_SIMPLE_ICON_SLUGS[key] ?? KNOWN_SIMPLE_ICON_SLUGS[baseKey];
  if (slug) {
    candidates.push(`https://cdn.simpleicons.org/${encodeURIComponent(slug)}`);
  }
  const officialDomain = KNOWN_OFFICIAL_DOMAINS[baseKey];
  if (officialDomain) {
    candidates.push(
      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(officialDomain)}&sz=64`,
    );
  }
  const host = extractHostname(params.homepageUrl);
  if (host && host !== officialDomain) {
    // 非 GitHub 连接器绝不拿 github.com 文档地址当品牌 Logo
    if (!(host.endsWith("github.com") && baseKey !== "github")) {
      candidates.push(
        `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`,
      );
    }
  }
  return candidates;
}

export interface ConnectorLogoProps {
  id: string;
  name: string;
  homepageUrl?: string | null;
  monogram?: string;
  accentHex?: string;
  size?: "sm" | "md";
  className?: string;
}

export function ConnectorLogo({
  id,
  name,
  homepageUrl,
  monogram,
  accentHex,
  size = "md",
  className,
}: ConnectorLogoProps) {
  const candidates = buildLogoCandidates({ id, homepageUrl });
  const [attempt, setAttempt] = useState(0);

  const sizeClass =
    size === "sm"
      ? "h-9 w-9 rounded-[24%] text-[12px]"
      : "h-10 w-10 rounded-[24%] text-[13px]";
  const label = (monogram ?? name.trim().slice(0, 2)).toUpperCase();
  const bg = accentHex ?? stableFallbackColor(id || name);

  if (attempt < candidates.length) {
    const src = candidates[attempt];
    const isSimpleIconSvg = src.includes("cdn.simpleicons.org");
    return (
      <span
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden border border-border bg-white",
          sizeClass,
          isSimpleIconSvg ? "p-1.5" : "p-0",
          className,
        )}
      >
        <img
          src={src}
          alt={`${name} logo`}
          loading="lazy"
          referrerPolicy="no-referrer"
          className={cn(
            "h-full w-full",
            isSimpleIconSvg ? "object-contain" : "object-cover",
          )}
          onError={() => setAttempt((prev) => prev + 1)}
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center font-bold tracking-tight text-white",
        sizeClass,
        className,
      )}
      style={{ backgroundColor: bg }}
    >
      {label}
    </span>
  );
}
