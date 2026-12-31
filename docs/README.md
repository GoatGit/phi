# PHI 文档 / Documentation

[仓库首页](../README.md) · [English overview](../README.en.md)

## 开始使用 / Get started

[五分钟体验视觉反馈](guides/workbench-first-run.md) · [工作台竞争力分析与投入路线图](design/workbench-competition-roadmap.md) · [产品体验与可靠性审查（2026-12-30）](design/product-audit-2026-12-30.md)

| 文档 / Guide | 简体中文 | English | 日本語 |
| --- | --- | --- | --- |
| 首次安装与请求 / First request | [上手指南](getting-started.md) | [Getting started](getting-started.en.md) | — |
| Codex 使用 DeepSeek / DeepSeek in Codex | [中文](guides/codex-deepseek-routing-guide-zh.md) | [English](guides/codex-deepseek-routing-guide-en.md) | [日本語](guides/codex-deepseek-routing-guide-ja.md) |
| Codex 使用 Kimi / Kimi in Codex | [中文](guides/codex-kimi-routing-guide-zh.md) | [English](guides/codex-kimi-routing-guide-en.md) | [日本語](guides/codex-kimi-routing-guide-ja.md) |
| Codex 使用 Claude / Claude in Codex | [中文](guides/codex-claude-routing-guide-zh.md) | [English](guides/codex-claude-routing-guide-en.md) | [日本語](guides/codex-claude-routing-guide-ja.md) |
| Claude Code 使用 Codex / Codex in Claude Code | [中文](guides/claude-codex-routing-guide-zh.md) | [English](guides/claude-codex-routing-guide-en.md) | [日本語](guides/claude-codex-routing-guide-ja.md) |
| 保留 Codex 官方登录 / Preserve Codex login | [中文](guides/codex-official-auth-preservation-guide-zh.md) | [English](guides/codex-official-auth-preservation-guide-en.md) | [日本語](guides/codex-official-auth-preservation-guide-ja.md) |
| 统一 Codex 会话历史 / Unified Codex history | [中文](guides/codex-unified-session-history-guide-zh.md) | [English](guides/codex-unified-session-history-guide-en.md) | [日本語](guides/codex-unified-session-history-guide-ja.md) |

[聚合模式指南（中文）](guides/aggregation-mode-guide-zh.md)补充说明聚合模型的选择与路由。部分指南和图片沿用上游术语；当前 PHI 的页面与可用功能以安装版本为准。

Some guides and images retain upstream terminology. Use your installed PHI version as the reference for current screens and available features.

## 开发与维护 / Development and maintenance

- [贡献指南 / Contributing](../CONTRIBUTING.md)：环境、架构、测试与 PR 约定。
- [官网 / Website](website.md)：三语页面生成、更新日志与 Cloudflare Pages 部署。
- [Ghostty 终端 / Embedded terminal](../scripts/ghostty/README.md)：macOS SDK、原生测试与第三方许可。
- [Fork 基线 / Fork provenance](../FORK-BASELINE.md)：上游来源与快照核验边界。
- [安全策略 / Security policy](../SECURITY.md)：信任边界、敏感数据与私密报告渠道。
- [已知限制 / Known limitations](known-limitations.md)：安装包签名现状、真机验证范围与更新方式。
- [开源准备清单 / Open-source readiness](OPEN_SOURCE_CHECKLIST.md)：公开前需要核验的仓库设置、历史扫描与发布材料。
- [更新日志 / Changelog](../CHANGELOG.md)。

## 设计与历史资料 / Design references

[V1 设计文档](V1/README.md)记录产品规划、数据模型、网关、适配层与终端设计，主要使用中文。设计目标可能先于实现，不能将设计稿直接视为已发布的功能说明。

The [V1 design documents](V1/README.md), primarily in Chinese, record product plans and technical decisions. Design goals may precede implementation; they are not a release feature checklist.

[历史用户手册 / Historical user manual](user-manual/en/README.md)保留用于追溯上游功能和操作；新用户请从上方 PHI 上手指南开始。
