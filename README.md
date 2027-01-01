<div align="center">

<img src="docs/logo/phi-app-icon.png" alt="PHI" width="92" />

# PHI

**一人成军，各司其职。**

PHI 是你的多 Bots 工作台，一个人指挥上百个 AI Bots 干活。拉群分工、赛马接力。代码各自在独立副本里改，没问题再合并；内置模型网关，断线自动换。多端协作，时时在线。

[![CI](https://github.com/GoatGit/phi/actions/workflows/ci.yml/badge.svg)](https://github.com/GoatGit/phi/actions/workflows/ci.yml)
[![Download](https://img.shields.io/badge/download-Releases-f97316)](https://github.com/GoatGit/phi/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#download)
[![MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

简体中文 · [English](README.en.md)

[下载安装](https://github.com/GoatGit/phi/releases/latest) · [官网](https://usephi.dev) · [快速上手](docs/getting-started.md) · [文档](docs/README.md) · [五分钟体验视觉反馈](docs/guides/workbench-first-run.md) · [反馈问题](https://github.com/GoatGit/phi/issues/new/choose)

</div>

---

## PHI 能帮你省什么事

- **不断线 + 可记账的本地 AI 流量网关**：覆盖 Anthropic Messages / OpenAI Chat / OpenAI Responses（含 WebSocket）/ Gemini 原生四协议透传与转换，内置熔断、自动故障切换（Failover 救回）、Prompt Cache 注入、Thinking 整流与本地成本账本。支持 `phi gateway` 独立无头模式，一条命令让任意外部 IDE / CLI / SDK 接入。
- **无云 P2P 多机 Mesh + 双端手机端**：基于 `iroh` 端到端加密直连（无 PHI 云账号、无需公网 IP），把家里电脑、公司笔记本、服务器和手机连成私有网络，直接访问远端工作区、Bot/群组、收件箱、审阅合并与终端；同时提供 `phi daemon start --with-gateway` 独立无头守护进程。
- **拉个群，让不同 AI 分工干活**：内置总管和不同特长的 AI 伙伴（25 套重绘卡通头像）。你可以点名找某一位单独聊，也可以让几位**同题竞跑**（Arena）或**自动接力**（Relay），中间随时叫停改方向；每个项目和助手都有独立的**话题**和**双层记忆**。
- **零迁移原生工作台 + 纯 TUI 主题**：打开文件夹即用 **对话 / 看板 / 审阅 / 文件 / 终端 / 历史**，任务在独立 Git worktree 里修改、逐行评审后一键合并或提 PR；设置里可一键切换为纯黑曜石等宽 + `h/l/j/k/gg/G/?` 键盘导航的 **TUI 主题**。
- **顺手连上你常用的软件**：授权一次 GitHub、Gmail、Notion、Discord 等服务，AI 就能在对话里直接查信息、看进度，也能配合入站 Webhook 自动响应事件。

## 一眼分清：话题 vs 会话

- **话题**：你在 PHI 里和 AI 伙伴或群组聊的对话。支持比方案、自动接力、记住项目习惯、改名和防误删。
- **会话**：你以前在 Claude Code、Codex、Gemini CLI 等工具里聊过的历史记录。PHI 帮你汇总到一起，方便按项目搜索、查看和回去接着聊。

## 隐私与安全

- 所有配置、聊天记录、记忆和费用统计默认保存在你本机的 `~/.phi/`，**不需要注册 PHI 账号**。
- 只有你真正发消息调用模型、或者使用你授权的外部软件时，数据才会发给对应的服务商。
- 订阅登录凭证优先交给系统钥匙串保存。本地文件并不等于全盘加密，API 密钥、备份和导出文件仍需妥善保管，详见[安全策略](SECURITY.md)。

<a id="download"></a>

## 下载安装

前往 [GitHub Releases](https://github.com/GoatGit/phi/releases/latest) 选择对应系统（手机端 Android 最新安装包：[mobile-v0.1.4 APK](https://github.com/GoatGit/phi/releases/download/mobile-v0.1.4/PHI-0.1.4-arm64-v8a.apk)，iOS 审核中）：

| 系统 | 芯片 | 说明 |
| --- | --- | --- |
| macOS 13+ | Apple Silicon / Intel | 下载 `.dmg` 拖入「应用程序」，或下载 `.zip`（内置原生终端） |
| Windows 10 / 11 | x64 / ARM64 | 提供 `.msi` 安装版和 `Portable.zip` 便携版 |
| Linux | x64 / ARM64 | 提供 `.AppImage`、`.deb` 或 `.rpm` |

Windows 安装包目前未购买代码签名，系统可能提示「未知发布者」；各平台测试情况见[已知限制](docs/known-limitations.md)。

## 独立本地网关与无头守护进程

不想开桌面窗口，或想把其他 CLI / IDE / SDK 直接挂到 PHI 的故障切换、缓存与成本账本上：

```sh
# macOS 可先配别名
alias phi='/Applications/PHI.app/Contents/MacOS/phi'

# 1. 前台启动独立网关（仅监听回环地址）
phi gateway start --port 15821

# 2. 在其他终端一键注入环境变量
eval "$(phi gateway env)"
# 或只给单个工具注入：eval "$(phi gateway env --app claude)"

# 3. 后台无头常驻（适合 Mac mini / 服务器）
phi daemon start --with-gateway
phi daemon status
phi daemon stop
```

## 三步上手

1. **装好就聊**：打开软件，左侧已经准备好 **总管** 和几个常用助手，点开就能说话。
2. **填上你的模型**：点左下角「模型」图标，加上你的 API 密钥或订阅账号；想让 AI 查邮件/看 GitHub，再去「工具 → 连接器」授权。
3. **打开一个项目**：点左侧「工作区」旁边的 `+` 选一个文件夹，就能把聊天、任务、检查、终端全收进去。

更多示例：[快速上手](docs/getting-started.md) · [用 Codex 接 DeepSeek](docs/guides/codex-deepseek-routing-guide-zh.md) · [接 Kimi](docs/guides/codex-kimi-routing-guide-zh.md) · [接 Claude](docs/guides/codex-claude-routing-guide-zh.md)。

## 常见问题

**软件收费吗？送额度吗？** 软件开源免费，不送免费额度。你填自己的模型账号或密钥，费用由对应服务商收取。

**Windows / Linux 也能派任务吗？** 可以。三个系统都能聊天、派任务、看结果、记账；macOS 额外内置了原生终端窗口。

**可以独立作为本地网关给其他工具用吗？** 可以。运行 `phi gateway` 即可在回环地址启动完整本地网关，再执行 `eval "$(phi gateway env)"` 即可把 Claude Code / Codex / Gemini CLI 或其他兼容客户端零侵入接入 PHI 的故障切换、缓存与账本；无头环境可用 `phi daemon start --with-gateway`。

**多机联网现在能用了吗？** 已经可用。打开侧栏底部的「**多端中心**」，通过 6 位一次性配对码与另一台电脑或 iOS / Android 手机建立端到端加密 P2P 直连（无 PHI 账号与云端消息存储）。

**为什么源码里还能看到 CC Switch？** PHI 基于 [CC Switch](https://github.com/farion1231/cc-switch) 早期快照（v4.0.8）独立发展而来，此后不再合并上游更新。详见 [Fork 基线](FORK-BASELINE.md)。

## 开发者：从源码运行

需要 Node.js（`.node-version`）、pnpm（`package.json`）、Rust（`rust-toolchain.toml`）、Go 1.26+ 及 [Tauri 2 环境依赖](https://v2.tauri.app/start/prerequisites/)；macOS 还需 Python 3.12+ 与 Xcode Command Line Tools。

```sh
git clone https://github.com/GoatGit/phi.git
cd phi
corepack enable
pnpm install --frozen-lockfile

# 仅 macOS：首次构建内嵌终端 SDK
python3 scripts/build_ghostty.py

pnpm dev
```

需要隔离测试数据时，启动前设置 `PHI_TEST_HOME`（例如 `export PHI_TEST_HOME="$PWD/tmp/phi-dev-home"`）；打包本地 macOS 应用运行 `pnpm build:local`。详情见[贡献指南](CONTRIBUTING.md)。

## 许可与致谢

采用 [MIT 许可证](LICENSE)，保留上游 CC Switch 作者 Jason Young 的版权声明，感谢所有贡献者。内嵌 macOS 终端基于 [Ghostty](scripts/ghostty/README.md)（[MIT 许可证](scripts/ghostty/GHOSTTY-LICENSE)）。

页面和软件里出现的第三方名称与图标归各自所有，仅用于说明兼容哪些工具，不代表官方背书或合作。
