<div align="center">

<img src="docs/logo/phi-app-icon.png" alt="PHI" width="92" />

# PHI

**一人成军，各司其职。**

不用再同时开着聊天框、终端、代码对比、待办清单和账单页来回切。PHI 把它们收进一个桌面窗口：**现在装在电脑上就能用，下一步支持多台电脑一起干活。**

[![CI](https://github.com/GoatGit/phi/actions/workflows/ci.yml/badge.svg)](https://github.com/GoatGit/phi/actions/workflows/ci.yml)
[![Download](https://img.shields.io/badge/download-Releases-f97316)](https://github.com/GoatGit/phi/releases/latest)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#download)
[![MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

简体中文 · [English](README.en.md)

[下载安装](https://github.com/GoatGit/phi/releases/latest) · [官网](https://phi.semibot.ai) · [快速上手](docs/getting-started.md) · [文档](docs/README.md) · [反馈问题](https://github.com/GoatGit/phi/issues/new/choose)

</div>

---

## PHI 能帮你省什么事

- **拉个群，让不同 AI 分工干活**：内置总管和不同特长的 AI 伙伴（25 套重绘卡通头像）。你可以点名找某一位单独聊，也可以让几位**同时给方案挑最好的**，或者让它们**一棒接一棒自动接力**，中间随时叫停改方向。
- **记住你的习惯，不用每次从头讲**：每个项目和助手都有独立的**话题**和**记忆**。聊过的重要规矩记下来，下次换个话题它依然记得。
- **一个项目，全装在一起**：打开文件夹就能用 **聊天 / 任务 / 检查 / 终端 / 历史**。不用在好几个软件之间来回找。
- **不怕它把你的代码改乱**：派出去的任务都会在**单独副本**里修改，不影响你手头正在做的工作。做完可以逐行留评论打回重改，满意了点一下直接合并或提 PR。
- **顺手连上你常用的软件**：授权一次 GitHub、Gmail、Notion、Discord 等服务，AI 就能在对话里直接帮你查信息、看进度，不用手动复制粘贴。
- **模型随便换，花了多少钱一目了然**：不管你用的是哪家的模型或订阅，都能统一接进来；一家报错自动切到下一家，每天花了多少 Token 和钱自动记账。
- **明天更进一步（规划中）**：现在默认把数据留在你自己的电脑上、不需要注册账号；下一步会支持**多机联网**，让家里的电脑、公司笔记本和服务器连成一张网一起干活。

## 一眼分清：话题 vs 会话

- **话题**：你在 PHI 里和 AI 伙伴或群组聊的对话。支持比方案、自动接力、记住项目习惯、改名和防误删。
- **会话**：你以前在 Claude Code、Codex、Gemini CLI 等工具里聊过的历史记录。PHI 帮你汇总到一起，方便按项目搜索、查看和回去接着聊。

## 隐私与安全

- 所有配置、聊天记录、记忆和费用统计默认保存在你本机的 `~/.phi/`，**不需要注册 PHI 账号**。
- 只有你真正发消息调用模型、或者使用你授权的外部软件时，数据才会发给对应的服务商。
- 订阅登录凭证优先交给系统钥匙串保存。本地文件并不等于全盘加密，API 密钥、备份和导出文件仍需妥善保管，详见[安全策略](SECURITY.md)。

<a id="download"></a>

## 下载安装

前往 [GitHub Releases](https://github.com/GoatGit/phi/releases/latest) 选择对应系统：

| 系统 | 芯片 | 说明 |
| --- | --- | --- |
| macOS 13+ | Apple Silicon / Intel | 下载 `.dmg` 拖入「应用程序」，或下载 `.zip`（内置原生终端） |
| Windows 10 / 11 | x64 / ARM64 | 提供 `.msi` 安装版和 `Portable.zip` 便携版 |
| Linux | x64 / ARM64 | 提供 `.AppImage`、`.deb` 或 `.rpm` |

Windows 安装包目前未购买代码签名，系统可能提示「未知发布者」；各平台测试情况见[已知限制](docs/known-limitations.md)。

## 三步上手

1. **装好就聊**：打开软件，左侧已经准备好 **总管** 和几个常用助手，点开就能说话。
2. **填上你的模型**：点左下角「模型」图标，加上你的 API 密钥或订阅账号；想让 AI 查邮件/看 GitHub，再去「工具 → 连接器」授权。
3. **打开一个项目**：点左侧「工作区」旁边的 `+` 选一个文件夹，就能把聊天、任务、检查、终端全收进去。

更多示例：[快速上手](docs/getting-started.md) · [用 Codex 接 DeepSeek](docs/guides/codex-deepseek-routing-guide-zh.md) · [接 Kimi](docs/guides/codex-kimi-routing-guide-zh.md) · [接 Claude](docs/guides/codex-claude-routing-guide-zh.md)。

## 常见问题

**软件收费吗？送额度吗？** 软件开源免费，不送免费额度。你填自己的模型账号或密钥，费用由对应服务商收取。

**Windows / Linux 也能派任务吗？** 可以。三个系统都能聊天、派任务、看结果、记账；macOS 额外内置了原生终端窗口。

**多机联网什么时候上？** 正在路线图中，当前版本先把单机体验打磨稳定。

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
