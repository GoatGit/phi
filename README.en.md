<div align="center">

<img src="docs/logo/phi-app-icon.png" alt="PHI" width="92" />

# PHI

**One person, a full team. Each in their role.**

Direct a team of bots with layered memory, structured handoffs, and connected tools—from chat, planning, and isolated coding to inline review and PR delivery—**local-first today, built to expand into multi-machine networking next.**

[![CI](https://github.com/GoatGit/phi/actions/workflows/ci.yml/badge.svg)](https://github.com/GoatGit/phi/actions/workflows/ci.yml)
[![Download](https://img.shields.io/badge/download-Releases-f97316)](https://github.com/GoatGit/phi/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#download)
[![MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

[简体中文](README.md) · English

[Download](https://github.com/GoatGit/phi/releases/latest) · [Website](https://phi.semibot.ai/en/) · [Getting Started](docs/getting-started.md) · [Docs](docs/README.md) · [Issues](https://github.com/GoatGit/phi/issues/new/choose)

</div>

---

## Why PHI

Modern AI development fragments your focus across chat tabs, terminals, Git branches, task boards, external tool integrations, and billing dashboards.

PHI started as a config manager and local gateway for AI coding CLIs. Today it is a complete **AI team collaboration workbench**:

- **Bots & Group Collaboration**: Ships with a built-in **Lead** host and customizable specialist bots (25 custom-illustrated cartoon avatars). Supports **@mentions**, **Arena mode** (side-by-side multi-model competition), and **Relay mode** (multi-hop collaboration with human steering). Each bot/group has dedicated **Topics** (empty-topic reuse, inline rename, workspace badges, two-step delete confirmation) and **dual-layer memory** (global + workspace overlay).
- **5-Tab Workspace Workbench**: Organize every repository into **Chat / Board / Review / Terminal / Sessions** in one window. Includes embedded native Ghostty terminals and Zellij persistence on macOS plus a cross-platform headless worker (`ProcessWorker`). Dispatch isolates edits in **Git worktrees** with `.phi/worktree.yml` hooks.
- **Inline Review & PR Delivery**: Read full file context alongside diffs, leave line-level notes to send back for rework, and ship directly with **Merge / Squash** or **push & create PR** (dirty main-worktree guards and automatic conflict rollback).
- **Connectors, MCP & Inbound Webhooks**: Unified connector catalog (GitHub, Gmail, Notion, Discord, Slack, and more) supporting OAuth, API keys, and custom credentials. Authorized HTTP MCP tools mount directly into the bot chat loop; inbound webhooks normalize **GitHub / GitLab / Linear / Sentry** payloads with HMAC-SHA256 verification.
- **Multi-Protocol Gateway & Cost Ledger**: Pass through or translate across OpenAI Chat, OpenAI Responses, Anthropic Messages, and Gemini Native with direct or route-group policies, failover, circuit breaking, tracing, and a local cost ledger.
- **Signature Craft & i18n**: Built with **Tauri 2 + Rust + React + TypeScript**, warm-paper light and charcoal dark liquid-glass themes, the bespoke **Phi Caliper icon system** (`PhiIcons` with selective amber LED accents), and 4 languages (zh-CN, zh-TW, en, ja).

## Architecture Layers

| Layer | Responsibilities |
| --- | --- |
| **Collaboration** | Bots & Groups, Lead host, @mention / Arena / Relay, Topics, dual-layer memory (global + workspace), in-flight state persistence |
| **Execution** | 5-tab workspace workbench (Chat / Board / Review / Terminal / Sessions), Super Agent scheduler, Git worktree isolation & hooks, Ghostty / Zellij / ProcessWorker |
| **Connectivity** | Unified connector catalog & Composio MCP bridge, HTTP MCP tool injection into chat loops, multi-source webhook normalization & HMAC control plane |
| **Gateway** | 4-protocol pass-through & translation (Chat / Responses / Messages / Gemini), direct & route groups, failover, circuit breaker, cost ledger & trace |
| **Roadmap** | **Multi-machine networking & cross-device node collaboration (planned)**: extend the workbench across multiple machines |

## Local-First & Security Boundaries

PHI runs **local-first today**: configs, topics, dual-layer memory, agent definitions, and the usage ledger live in `~/.phi/` with **no PHI cloud account required**.

- **Network access**: Data leaves your machine only when calling configured providers, using OAuth connectors, downloading skills, checking updates, or enabling remote sync.
- **Credentials**: Subscription OAuth tokens prefer the OS keychain. Local storage does not automatically encrypt every file—back up existing CLI configs before enabling management. See [SECURITY.md](SECURITY.md).
- **Execution isolation**: Agents run only when you explicitly dispatch a task, always inside an isolated worktree. Local merges refuse dirty primary worktrees and roll back cleanly on conflicts.

<a id="download"></a>

## Download

Grab the installer for your OS and architecture from [GitHub Releases](https://github.com/GoatGit/phi/releases/latest).

| OS | Architecture | Package |
| --- | --- | --- |
| macOS 13+ | Apple Silicon / Intel | `.dmg` or `.zip` (includes embedded Ghostty terminal) |
| Windows 10 / 11 | x64 / ARM64 | `.msi` installer or `Portable.zip` |
| Linux | x64 / ARM64 | `.AppImage`, `.deb`, or `.rpm` |

Windows installers are currently unsigned and may trigger SmartScreen warnings. See [known limitations](docs/known-limitations.md).

## Quick Start

1. **Open & chat**: Built-in **Lead** and starter bots/groups are ready in the sidebar.
2. **Connect models & tools**: Open **Routing → Providers / Apps** from the bottom dock; optionally authorize GitHub, Gmail, Notion, and other MCP tools in **Toolbox → Connectors**.
3. **Add a workspace**: Click `+` next to **Workspaces** and pick a project directory to unlock **Chat / Board / Review / Terminal / Sessions**.

See [docs/getting-started.md](docs/getting-started.md) and [docs/guides/](docs/guides/) for model routing recipes.

## Build from Source

Requires Node.js (`.node-version`), pnpm (`package.json`), Rust (`rust-toolchain.toml`), Go 1.26+ (subscription engine sidecar), and [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/). macOS also needs Python 3.12+ and Xcode Command Line Tools.

```sh
git clone https://github.com/GoatGit/phi.git
cd phi
corepack enable
pnpm install --frozen-lockfile

# macOS only: build the embedded Ghostty terminal SDK
python3 scripts/build_ghostty.py

pnpm dev
```

Set `PHI_TEST_HOME` to isolate dev data; run `pnpm build:local` to build an ad-hoc signed macOS app bundle.

## FAQ

**Does PHI include free model credits?** No. You bring your own provider API keys or supported subscriptions.

**What is the difference between Topics and Sessions?** **Topics** (`BotThread`) are PHI-managed bot/group conversations supporting Arena, Relay, and dual-layer memory. **Sessions** are external CLI histories parsed locally for browsing, searching, and resuming.

**Do Windows and Linux support agent dispatch?** Yes, via the built-in cross-platform headless worker (`ProcessWorker`).

**When is multi-machine networking coming?** Multi-machine networking and cross-device node collaboration are on the roadmap; current releases focus on rock-solid local-first execution.

## License & Credits

MIT License ([LICENSE](LICENSE)), preserving upstream copyright from [CC Switch](https://github.com/farion1231/cc-switch) (v4.0.8 snapshot, independently evolved since). Embedded macOS terminal powered by [Ghostty](scripts/ghostty/README.md) ([license](scripts/ghostty/GHOSTTY-LICENSE)).

Third-party product names and icons are trademarks of their respective owners, shown solely to indicate compatibility and without official endorsement.
