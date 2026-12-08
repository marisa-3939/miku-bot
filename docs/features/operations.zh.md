# 运维说明

`start-controller.cmd` 接受 `MIKU_NODE`、`MIKU_CONFIG_FILE` 和 `MIKU_ENTRY`。可在旁边创建被 Git 忽略的 `.miku-local.cmd`，设置管理员指定的路径，供双击启动使用；该文件不应包含凭据。源码检出不依赖特定开发机安装路径。

[English](operations.md)

## 启动

使用 Windows 与 Node 24。新安装遵循[源码安装](../../README.zh.md)，已有安装遵循[迁移说明](../migrations/v1.0.0.zh.md)。使用 `启动Bot.cmd` 时设置 `MIKU_NODE`、`MIKU_CONFIG_FILE` 和 `MIKU_ENTRY`；兼容已有 `EVOLVE_*` 启动环境变量。`--check` 只验证文件和 Node 版本，不启动聊天，也不证明模型可用。模型文本不能选择执行路径。

## 配置与服务

私有配置和凭据不得进入 Git。`application.agent` 配置独立执行限额；`application.services` 显式配置可选 NapCat、向量、语音识别、语音合成、行为和图像特征进程。可执行文件、参数、模型资源及令牌文件由管理员管理。默认源码安装不启用这些服务。[QQ](qq-adapter.zh.md)、[记忆](event-memory.zh.md)及[表情](sticker-cache.zh.md)说明相关行为。

## 备份与恢复

使用 SQLite 备份接口，不能只复制正在使用的数据库主文件，已提交数据可能仍在 WAL。应用、配置和数据库版本一起保存。正常历史、附件及完整模型证据不过期。私有测试报告保留在仓库之外。

管理台关闭操作或 Ctrl+C 会停止准入，并等待任务和服务退出。替换数据前确认进程退出。重复启动会在打开数据库前返回 `CONTROLLER_ALREADY_RUNNING`；请使用已有管理台，或先停止已有控制器再启动。结果未知的请求、工具和投递保持停止待检查。升级后若已接收新流量，恢复旧数据库会丢弃数据，不属于自动回滚选项。

检查管理台服务状态及有限日志、模型渠道、磁盘空间和单次请求记录。管理台能够响应不代表模型调用或 QQ 投递成功。
