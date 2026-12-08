# Changes / 更新说明

## 1.2.0

Stable publication of the current independent Miku Bot. Includes conversation plugins and story sessions, reply-driven summaries, optional persona memory, classified inference retries, five-dimensional mood, configurable scene policies and QQ sign-in health. See the feature and migration guides before upgrading an existing runtime. Stable source and Windows ZIP releases use independently audited content and synthetic replay fixtures.

发布当前独立 Miku Bot 稳定版，包含会话插件与故事会话、回复驱动摘要、可选人物记忆、分类推理重试、五维情绪、可配置场景策略和 QQ 登录健康状态。现有运行环境升级前请阅读功能与迁移文档。稳定源码和 Windows ZIP 使用独立审查的内容与合成回放样本。

## 1.1.0

Stable-source export, independent synthetic replay fixtures, privacy preflight and verified Windows ZIP installation. This version also includes the post-1.0.0 chat-memory, layer-monitor and runtime ownership updates documented in the feature and migration guides. Product versioning remains independent of SQLite schema and build fingerprints.

新增稳定源码导出、独立合成回放样本、公开内容预检及 Windows ZIP 安装验证。本版本同时包含 1.0.0 之后的聊天记忆、层监控及运行实例管理更新，具体行为见功能和迁移文档。产品版本、SQLite schema 和构建指纹分别维护。

## 1.0.0

First formal Miku Bot baseline: independent in-process agent, controlled tools, internal/QQ chat, event/person memory, proactive behavior, media and optional local services. DSH/Cordis runtime, SDK, profile and build dependencies are removed; the existing interface is maintained independently. Legacy execution evidence and normal chat data remain readable. See the migration guide before upgrading a running installation.

首个正式版本以独立智能体为基线，保留现有聊天、工具、记忆、行为和媒体能力。此前处于本地测试阶段，部分模块更新未逐次同步 GitHub，因此早期仓库记录不代表完整开发进度。从本基线开始，每个模块更新必须连同测试、配置和文档提交并推送 main，远端提交可核验后才视为完成。
