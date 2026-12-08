---
kind: reference
description: "使用固定内部会话、持久消息、附件和本机聊天执行。"
---

# 内部伴侣

[English](companion.md) | 中文

## 概述

使用默认管理端口时，内部适配器在 `http://127.0.0.1:31080/dashboard` 提供一个持久会话。控制器负责消息、记忆、计数模型工作和本机投递。聊天台使用独立维护的页面布局、主题、Markdown、输入框和设置组件。`/` 跳转到新面板，`/old` 及其资源返回 404。

## 目录

- [配置与使用](#configure-and-use)
- [HTTP 接口](#http-interface)
- [导入与持久化](#import-and-persistence)
- [停止与恢复](#pause-and-recovery)
- [开发备注](#dev-note)

<a id="configure-and-use"></a>
## 配置与使用

通过 `application.agent` 配置本机运行时，并在 `console.dashboardAssets` 中提供绝对 `html`、`javascript` 和 `css` 路径。内部适配器持有固定主会话；可选 QQ 接入按[事件记忆与服务](event-memory.zh.md)单独配置。自演化保持退役。启动见[运维手册](operations.zh.md)，本机进程见[运行时归属](controller-reference.zh.md#runtime-ownership)。

内部聊天需要模型渠道凭据、数据库、附件目录和已构建前端资源，不需要 OneBot 凭据、QQ 账号、NapCat 监听、Docker 镜像或业务插件产物。`application.companion` 配置事件轮询、事件批量大小、历史分页大小、文字／附件限额及可选的一次性 `importConversation`；默认值以源码 schema 为准。

通过 `/dashboard#chat-settings` 启用回复并编辑行为、预设及功能提示词，通过 `/dashboard#models` 管理 API 渠道和各功能模型。修改作用于后续接收任务；已有回复与摘要保留已解析的模型和强度。新输入排在当前回复批次之后。停止取消该批次，同时保留已接收历史及已提交回复。

可发送文字、受支持的栅格图片、TXT、Markdown、CSV、文字 PDF、DOCX 或 XLSX。文件通过会话范围的 `read_files` 工具使用内置本机提取。音频和动态业务插件不可用。不支持或损坏的文件保留明确失败状态，不转为指令或可执行输入。

通过[适配器管理](adapters.zh.md)启用内部插件并创建独立调试会话；主入口固定，调试导航与永久删除规则由该参考页定义。

<a id="http-interface"></a>
## HTTP 接口

`/api/companion/` 下的路由绑定回环管理源。变更要求同源 JSON。服务器选择固定会话，调用方不能选择其他会话。响应不包含凭据、执行授权或附件路径。

| 方法与路由 | 请求 | 结果 |
| --- | --- | --- |
| GET `status` | 无 | 会话、epoch、模型、退役／停用标记、工作、记忆和事件游标 |
| GET `history` | 可选正数 `before` 与 1 至 500 的 `limit` | 有序分页、旧页游标及最新接收序号 |
| POST `send` | UUID `requestId`、`text`、可选 UUID `attachments` | 持久回执；同一 ID 改变输入时拒绝 |
| POST `upload` | 显示用 `name`、`mime`、规范 `base64` | 具有归属的不透明附件句柄和显示元数据 |
| GET `attachment` | UUID `id` | 具有归属的栅格预览或文档下载 |
| POST `cancel` | 空对象 | 当前回复停止后完成 |
| GET `events` | 可选 `after` 或 `Last-Event-ID` | 持久 SSE（Server-Sent Events）`change` 通知和 `status` 快照 |

`PlatformMessage` 携带品牌化的适配器、会话、消息和参与者 ID、显式角色、时间及片段。`ConversationChat` 接收输入并串行生成／投递。访问与投递提供者拥有平台策略。会话 ID 不授予访问其他平台或发送 QQ 消息的权限。

<a id="import-and-persistence"></a>
## 导入与持久化

`application.companion.importConversation` 仅选择一次来源。导入复制完整可见上下文及最新尾部，保留顺序、时间、来源身份、回复引用和参与者映射；不复制排队任务、重试或投递批次，也不生成回复。可用不可变文件获得新的会话所属句柄；缺失文件保留不可用标记。原始聊天记录继续保存。

会话注册记录即导入回执：重启和清空上下文都不会重新导入旧历史。种子窗口标记在第一次准备时保留完整导入，之后再应用普通保留及摘要规则。[控制器数据迁移](controller-reference.zh.md#database-and-observations)保留聊天记录并移除演化状态，不重写已发布 DSH Session 代次。

内部投递以派发身份及批次下标，在同一事务中提交消息插入和进度。关闭浏览器、重复输入或重启不能再次插入已提交回复。摘要、固定请求上下文、重试时限及计数遵循[聊天行为](chat-context.zh.md#conversation-memory)。历史、附件字节、完整请求／响应、用量和 Session 记录不设置自动过期。

<a id="pause-and-recovery"></a>
## 停止与恢复

自演化和动态插件永久退役。聊天摘要、重试及模型发现独立继续。旧演化变更路由返回 `410 EVOLUTION_RETIRED`；旧审批或发布不能启用它们。总览管理明确配置的 NapCat 和向量服务，不能启动运行时升级器。

替换应用或恢复数据前，停止接收工作、等待在途任务结束并确认控制器／子进程退出。使用一致性 SQLite 备份与匹配配置。旧软件不能打开更新的控制器 schema。模型结果、工具效果和进程清理未知时，可见地保持停止以供检查；恢复不会静默重放。

<a id="dev-note"></a>
## 开发备注

控制器测试覆盖重放、隔离、本机投递和取消。录制响应无需真实推理即可验证组合。本机正式验收还要求真实内部回复、永久数据核对，以及 Docker 关闭时的两次重启。
