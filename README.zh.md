# Miku Bot

[稳定版本与 Windows ZIP 下载](https://github.com/marisa-3939/miku-bot/releases)。

[English](README.md)

Miku Bot 是独立的 Windows 聊天应用，提供 React 管理台、内部与 QQ 会话、受控工具、事件与人物记忆、主动交流、表情以及可选语音服务。智能体直接运行在控制器内，无需安装 DSH、Cordis、Docker 或其他智能体框架。

## 从源码安装

安装 Node 24 和 pnpm 11.28.5，克隆本仓库后执行：

```powershell
pnpm install --frozen-lockfile
pnpm run build
pnpm run stage C:/Miku/runtime/app
pnpm --dir C:/Miku/runtime/app install --prod --frozen-lockfile
```

先创建 `C:/Miku/runtime`，暂存目标 app 目录必须不存在。在本地终端私下设置 `MIKU_GATEWAY_KEY`，再创建配置：

```powershell
pnpm run configure C:/Miku/runtime https://your-provider.example/v1
$env:MIKU_CONFIG_FILE = 'C:/Miku/runtime/config/controller.json'
node C:/Miku/runtime/app/main.mjs
```

打开终端输出的管理台地址，配置模型渠道、刷新目录、选择 Chat 模型并开启回复。QQ 与 Python 服务需要另行配置及准备模型资源。仓库不包含凭据、模型权重或个人聊天数据。[运维说明](docs/features/operations.zh.md)介绍启动和恢复；[迁移说明](docs/migrations/v1.0.0.zh.md)适用于现有安装。

## 开发

执行 `pnpm run typecheck`、`pnpm run lint`、`pnpm test`、`pnpm run test:console`、`pnpm run check` 和 `pnpm run build`。智能体测试包含无密钥录制响应回放，真实模型及 QQ 验收另行进行。生产运行支持 Windows，Linux CI 验证可移植逻辑。

参阅[架构](docs/architecture.zh.md)、[聊天上下文](docs/features/chat-context.zh.md)、[层监控](docs/features/layer-monitor.zh.md)、[工具](docs/features/tools.zh.md)、[记忆](docs/features/event-memory.zh.md)、[适配器](docs/features/adapters.zh.md)及[贡献指南](CONTRIBUTING.zh.md)。网络、工具或投递结果未知时停止自动重放。正常历史和模型证据没有自动过期策略，存储占用会持续增长。

## 版本与来源

产品版本由 `package.json` 唯一维护，SQLite 版本与构建指纹独立。v1.0.0 是 Miku Bot 首个正式版本。此前处于本地测试阶段，部分模块更新未逐次同步 GitHub，因此早期仓库记录不代表完整开发进度。从本基线开始，每个模块更新必须连同测试和文档提交并推送 main。参阅[更新说明](CHANGELOG.md)。

部分界面与工具代码源自 MIT 许可的 DeepSeek Harness，现已在本项目独立维护，不依赖其框架；参阅[第三方声明](THIRD_PARTY_NOTICES.md)。未来的外部 DSH 能力服务不在本次实现范围。

[稳定源码与 ZIP 发布](docs/features/stable-release.zh.md)。

随应用部署的命令功能在[插件](docs/features/plugins.zh.md)中配置，其中[故事模式](docs/features/story-mode.zh.md)提供冻结上下文和私有日记。
