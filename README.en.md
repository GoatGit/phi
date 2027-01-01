<div align="center">

<img src="docs/logo/phi-app-icon.png" alt="PHI" width="92" />

# PHI

**One person, a full team. Each in their role.**

PHI is your multi-bot workbench—one person directing a hundred AI bots. Form groups to divide work, race ideas, and hand off tasks. Code changes stay in isolated copies until you merge. A built-in model gateway switches on failure automatically. Multi-device sync keeps you always connected.

[![CI](https://github.com/GoatGit/phi/actions/workflows/ci.yml/badge.svg)](https://github.com/GoatGit/phi/actions/workflows/ci.yml)
[![Download](https://img.shields.io/badge/download-Releases-f97316)](https://github.com/GoatGit/phi/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#download)
[![MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

[简体中文](README.md) · English

[Download](https://github.com/GoatGit/phi/releases/latest) · [Website](https://usephi.dev/en/) · [Getting Started](docs/getting-started.md) · [Docs](docs/README.md) · [Issues](https://github.com/GoatGit/phi/issues/new/choose)

</div>

---

## Why PHI

Modern AI development fragments your focus across chat tabs, terminals, Git branches, task boards, external tool integrations, and billing dashboards.

PHI started as a config manager and local gateway for AI coding CLIs. Today it is a complete **AI team collaboration workbench**:

- **Multi-Protocol AI Traffic Gateway & Cost Ledger**: Pass through or translate across Anthropic Messages, OpenAI Chat, OpenAI Responses (including WebSocket), and Gemini Native with circuit breaking, automatic **failover rescues**, prompt cache injection, thinking rectification, and a local cost ledger. Run standalone via `phi gateway` (or `phi daemon start --with-gateway`) so any external IDE, CLI, or SDK gets resilient routing with zero migration.
- **Cloud-Free P2P Multi-Machine Mesh & Mobile Apps**: Direct end-to-end encrypted QUIC/TLS networking (`iroh`) across your desktops, laptops, servers, and iOS/Android companion apps using ephemeral 6-digit pairing codes—no PHI account or cloud message storage. Access remote workspaces, bots/groups, task inbox, review/merge, and terminals from anywhere.
- **Bots & Group Collaboration**: Ships with a built-in **Lead** host and customizable specialist bots (25 custom-illustrated avatars). Supports **@mentions**, **Arena mode** (side-by-side multi-model competition), and **Relay mode** (multi-hop collaboration with human steering), with dedicated **Topics** and **dual-layer memory** (global + workspace overlay).
- **Zero-Migration Workbench & Pure TUI Mode**: Organize every repository into **Chat / Board / Review / Files / Terminal / Sessions** in one window with isolated **Git worktrees**, inline diff review, and one-click Merge/PR. Switch to the built-in **TUI theme** for flat obsidian monospace styling and vim-like pane navigation (`h/l/j/k/gg/G/?`).
- **Connectors, MCP & Inbound Webhooks**: Unified connector catalog (GitHub, Gmail, Notion, Discord, Slack, and more) with HTTP MCP tool injection and HMAC-SHA256 verified inbound webhooks.

## Architecture Layers

| Layer | Responsibilities |
| --- | --- |
| **Collaboration** | Bots & Groups, Lead host, @mention / Arena / Relay, Topics, dual-layer memory (global + workspace), in-flight state persistence |
| **Execution** | 5-tab workspace workbench (Chat / Board / Review / Terminal / Sessions), Super Agent scheduler, Git worktree isolation & hooks, Ghostty / Zellij / ProcessWorker |
| **Connectivity** | Unified connector catalog & Composio MCP bridge, HTTP MCP tool injection into chat loops, multi-source webhook normalization & HMAC control plane |
| **Gateway** | 4-protocol pass-through & translation (Chat / Responses / Messages / Gemini), direct & route groups, failover, circuit breaker, cost ledger & trace |
| **Mesh & Mobile** | `iroh` E2E encrypted P2P pairing, remote workspaces/bots/groups/inbox/review, iOS & Android companion apps, `phi daemon start --with-gateway` |

## Local-First & Security Boundaries

PHI runs **local-first today**: configs, topics, dual-layer memory, agent definitions, and the usage ledger live in `~/.phi/` with **no PHI cloud account required**.

- **Network access**: Data leaves your machine only when calling configured providers, using OAuth connectors, downloading skills, checking updates, or enabling remote sync.
- **Credentials**: Subscription OAuth tokens prefer the OS keychain. Local storage does not automatically encrypt every file—back up existing CLI configs before enabling management. See [SECURITY.md](SECURITY.md).
- **Execution isolation**: Agents run only when you explicitly dispatch a task, always inside an isolated worktree. Local merges refuse dirty primary worktrees and roll back cleanly on conflicts.

<a id="download"></a>

## Download

Grab the installer for your OS and architecture from [GitHub Releases](https://github.com/GoatGit/phi/releases/latest) (Android companion APK: [mobile-v0.1.4](https://github.com/GoatGit/phi/releases/download/mobile-v0.1.4/PHI-0.1.4-arm64-v8a.apk); iOS in App Store review).

| OS | Architecture | Package |
| --- | --- | --- |
| macOS 13+ | Apple Silicon / Intel | `.dmg` or `.zip` (includes embedded Ghostty terminal) |
| Windows 10 / 11 | x64 / ARM64 | `.msi` installer or `Portable.zip` |
| Linux | x64 / ARM64 | `.AppImage`, `.deb`, or `.rpm` |

Windows installers are currently unsigned and may trigger SmartScreen warnings. See [known limitations](docs/known-limitations.md).

## Standalone Gateway & Headless Daemon

Run PHI's traffic gateway without a GUI window, or attach any external CLI, IDE, or SDK to its failover, caching, and cost ledger:

```sh
# macOS convenience alias
alias phi='/Applications/PHI.app/Contents/MacOS/phi'

# 1. Foreground local gateway (loopback-only)
phi gateway start --port 15821

# 2. Point any CLI/IDE/SDK at the gateway in another shell
eval "$(phi gateway env)"
# Or scope to one app: eval "$(phi gateway env --app claude)"

# 3. Headless background daemon (ideal for a Mac mini or server)
phi daemon start --with-gateway
phi daemon status
phi daemon stop
```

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

**Can I use PHI as a standalone local gateway for other tools?** Yes. Run `phi gateway` (or `phi daemon start --with-gateway` in headless environments), then `eval "$(phi gateway env)"` to point Claude Code, Codex, Gemini CLI, or any compatible SDK at PHI's failover, caching, and cost ledger.

**Is multi-machine networking available now?** Yes. Desktop and iOS/Android apps pair directly via ephemeral 6-digit codes over end-to-end encrypted P2P tunnels—no PHI account or cloud message storage required.

## License & Credits

MIT License ([LICENSE](LICENSE)), preserving upstream copyright from [CC Switch](https://github.com/farion1231/cc-switch) (v4.0.8 snapshot, independently evolved since). Embedded macOS terminal powered by [Ghostty](scripts/ghostty/README.md) ([license](scripts/ghostty/GHOSTTY-LICENSE)).

Third-party product names and icons are trademarks of their respective owners, shown solely to indicate compatibility and without official endorsement.
