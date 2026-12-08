---
kind: reference
description: "管理内置适配器及可永久删除的独立调试会话。"
---

# 适配器插件与调试会话

[English](adapters.md) | 中文

## 概述

在面板打开“适配器”，可启停内置插件并管理内部独立调试会话。固定的“陪伴对话”入口始终打开原主会话；调试历史、记忆、附件和模型证据不会进入主会话。

## 目录

- [管理会话](#manage-conversations)
- [插件接口](#plugin-interface)
- [HTTP 接口](#http-interface)
- [永久删除与持久化](#permanent-deletion-and-persistence)

<a id="manage-conversations"></a>
## 管理会话

两个适配器均在面板主内容区打开配置页。点击右上角“返回适配器”，或点击左侧导航中的“适配器”，均返回插件列表；导航收起时行为相同。

打开内部适配器配置，可查看受保护主会话及带名称、创建时间和状态的调试会话。新调试会话的历史和记忆为空，使用当前全局人设、模型和聊天参数；会话保留至手动删除。

打开调试条目会在“陪伴对话”下方新增一个临时命名子项并显示聊天；打开另一会话会替换此子项。返回主会话、进入其他面板页面或刷新会移除子项，切换应用或浏览器标签页不会。关闭导航不会删除会话或取消回复；草稿及异步结果只属于所选会话。

停用插件会拒绝新输入，取消所属排队、当前回复及来源分析，并等待操作结束；历史及已投递回复仍可读取。重新启用后接受新输入，不重放已取消任务。各会话共享额度，聊天／分析使用独立通道，见[表情处理](sticker-cache.zh.md#frozen-input-and-analysis)。

可选 QQ 提供方支持好友私聊及明确启用的群。[QQ 消息与语音](qq-adapter.zh.md)定义媒体、通知及回复行为。[事件记忆与服务](event-memory.zh.md)定义进程／登录管理、账号验证及独立事件库。打开 QQ 配置页，通过 `/api/adapters/qq/config` 编辑主人账号、启用的群及参与概率。保存后留在当前页；保存失败及自动状态刷新均保留草稿，离开配置页会丢弃未保存编辑。每个 QQ 会话显示私聊／群聊标识，并有独立、默认收起的只读历史。展开时加载消息并订阅更新，收起时停止更新并保留已加载页面。多个会话可以同时展开，各自提供限定高度的滚动区域、更早消息分页及失败重试。QQ 配置不创建内部调试会话。

<a id="plugin-interface"></a>
## 插件接口

控制器注册随应用交付的 `AdapterPlugin` 提供方，声明标识、显示信息、版本、能力、配置 schema、会话工厂及启动/停止操作；注册返回清理函数。注册表持有持久启用设置，并分别报告启动中、运行中、停止中、已停止或失败状态。

`ConversationService` 使用提供方给出的身份管理会话历史、附件、回执及调度，内部插件接入本地输入和投递。智能体在控制器内运行；适配器不能执行任意主机命令，不提供外部扩展包安装。

每个提供方声明 `capabilities.stickerClassification`。图片消息段保留原附件，根据平台原生元数据将 `data.mediaKind` 声明为 `image`、`sticker` 或 `unknown`。无法可靠分类时使用 `unknown`；文件名、尺寸及 MIME 均不足以判断。明确分类的表情通过共享[匹配与描述服务](sticker-cache.zh.md)处理，保留逐次投影决定，并维持当前会话的附件读取和发送检查。

<a id="http-interface"></a>

## HTTP 接口

所有接口使用现有回环来源，POST、PATCH 和 DELETE 要求同源 JSON。会话 ID 由服务端生成，每个会话操作都检查适配器归属及当前状态。

| 方法与地址 | 结果 |
| --- | --- |
| GET `/api/adapters/` | 插件声明、配置、期望与运行状态 |
| GET/PATCH `/api/adapters/internal/config` | 读取配置或设置 `enabled` 及可选 `config` |
| GET/POST `/api/adapters/internal/conversations` | 列出元数据，或使用 `{ name }` 创建 |
| DELETE `/api/adapters/internal/conversations/:id` | 接受永久删除并返回持久进度 |
| GET `/api/adapters/internal/conversations/:id/deletion` | 等待、运行、失败或已完成的删除状态 |
| `/api/adapters/internal/conversations/:id/{status,history,send,upload,attachment,cancel,events}` | 按指定会话隔离的[伴侣操作](companion.zh.md#http-interface) |

现有 `/api/companion/` 接口仍只指向主会话，不接受会话选择参数。请求 ID 去重和 SSE 游标按会话隔离；已删除会话读取返回 `410 CONVERSATION_GONE`，删除中的会话拒绝新操作。后端禁止删除主会话。

<a id="permanent-deletion-and-persistence"></a>
## 永久删除与持久化

永久删除不提供归档或恢复。确认后先禁止输入，仅取消目标调试会话，并等待执行及文件操作结束。持久任务删除其历史、记忆、投影、上传文件及提取文本、任务、回执、事件、模型正文、所属执行元数据和准确关联的 Session 目录。写入内容或启动子进程前即登记文件归属；受配置的存储根目录及链接检查限制文件清理范围。

失败状态持续可见并可重试，重启会继续未完成的删除而不重放模型。只有全部所属文件和内容记录均已清理才报告完成；进程结束或文件归属不确定时停止等待检查。其他已打开标签页返回主会话并丢弃被删会话的草稿。

保留不含正文的请求时间、模型、次数、提供方 token 用量及删除审计。请求详情保留 `contentDeleted` 标记，请求列表显示“内容已删除”。主会话证据及无关文件永久保留，不会被调试清理选中。

控制器 SQLite 保存插件配置、主/调试会话元数据、会话与请求组合回执、执行/调用/元数据/文件归属及可恢复删除任务。[控制器参考](controller-reference.zh.md#database-and-observations)定义当前数据版本。已发布 DSH Session 代际不变。调试会话的升级与回退要求见[升级指南](../migrations/v1.0.0.zh.md)。

## 开发说明

适配器测试覆盖隔离接入、停用、删除恢复、受保护主会话及用量保留；浏览器和真实模型验收使用明确创建的调试会话。
