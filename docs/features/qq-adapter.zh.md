---
kind: reference
description: "接入 QQ 媒体与通知，管理本机 SenseVoiceSmall 识别，并检查有回执的回复。"
---

# QQ 消息与本机语音识别

[English](qq-adapter.md) | 中文

## 概述

可选 QQ 适配器通过 NapCat 接收好友私聊和明确启用的群。在“适配器”配置主人账号、群及普通消息参与概率，并浏览会话历史；在“总览”管理本机语音服务。内部聊天继续作为独立适配器运行。

“总览”的 QQ / NapCat 卡片显示进程和 QQ 登录状态。登录失效或掉线时，卡片会提示使用 **扫码登录**。卡片也会显示登录处理、重连和登录状态读取失败。总览的“QQ 连接”指示控制器的 OneBot 适配器是否已连接。打开或刷新扫码登录时，管理台才会请求二维码图片。

QQ 工具选择和发送格式遵循统一[聊天工具协议](tools.zh.md)。每个 `messages` 元素对应一个气泡，多个 `segments` 仍属于同一气泡。

## 目录

- [消息与通知](#messages-and-notices)
- [安装语音识别](#install-speech-recognition)
- [GPU 生命周期](#gpu-lifecycle)
- [回复与恢复](#replies-and-recovery)

<a id="messages-and-notices"></a>
## 消息与通知

文字、@ 和引用保持原始顺序。图片和图片表情包保存为所属会话附件。原生 `sub_type` 为共享[表情缓存](sticker-cache.zh.md)区分图片与表情；首次保留图片，后续重复可以使用明确标记的描述。动态原图保留发送能力，模型使用静态 PNG 预览且仅按 SHA 复用。QQ 表情保留 ID 和可用名称，未映射名称明确标为未知。视频及合并转发仅占位。群文件上传与私聊文件消息遵循相同文件策略。

语音通过 NapCat 下载，在本机转换为单声道 16 kHz 音频，再由 SenseVoiceSmall 转写。历史、模型输入和记忆保留语音来源标记及原附件关联。语言与识别标签作为独立元数据，不冒充用户原话。空音频及下载、解码、识别失败均产生明确标记，沿用普通消息选择规则。

TXT、Markdown、CSV、TSV、JSON、JSONL、LOG、配置文本及常见源码支持严格 UTF-8 或带 BOM 的 UTF-16。不超过 2,000 个 Unicode 字符的文件以完整正文和文件名输入；更长文件仅提供文件名及超长提示，不包含前 2,000 字。其他文件仅占位；文件读取工具无法绕过 QQ 限制。已下载原文件遵循现有永久保存策略。

戳一戳通知保留操作者和目标，作为普通消息输入。它不等同 @，没有独立回复概率或自动回戳策略。没有平台 ID 的事件获得本地 ID；无法对不可区分的戳一戳通知进行精确去重。机器人自身通知不再次触发回复。

撤回保留原文。撤回当前合并回复的触发消息时，取消生成、续接和未发送部分；其他排队来讯继续处理。撤回历史背景消息不打断当前回复。下一轮前，控制器在保留上下文末尾追加持久撤回通知，不改写缓存消息投影。已经提交的操作仍需记录实际回执，取消不能撤销已发送操作。

<a id="install-speech-recognition"></a>
## 安装语音识别

安装 Python 3.12、支持 NVIDIA CUDA 的驱动及 FFmpeg，然后在仓库根目录执行：

```sh
python services/asr/provision.py --runtime C:/Miku/runtime
```

安装程序创建独立 Python 环境，固定 CUDA PyTorch 和 FunASR 依赖，下载固定修订的官方 SenseVoiceSmall 模型，并记录文件哈希及实际依赖版本。它生成 `config/sensevoice-asr.json` 和私有 token 文件。将生成的 `config/sensevoice-asr.service.json` 对象合并到控制器配置的 `application.services.asr`，再通过现有启动器重启。仅安装不会改变控制器启用状态。“总览”应显示 ASR 已配置，模型在首次转写时加载。

API 默认监听 `127.0.0.1:31883`，要求私有 bearer token。`GET /status` 报告模型、队列、GPU 和卸载状态。`POST /v1/audio/transcriptions` 接收 `application/octet-stream` 音频正文和用于诊断的 `X-Request-ID`，JSON 响应包含 `text`、`language`、`tags`、`model` 和 `status`。`POST /shutdown` 停止接入并等待所属任务。凭据及本机路径不进入模型上下文。

修改控制器 `maxAttachmentBytes` 时，同步设置 ASR 的 `maximumBytes`。默认限制为 20 MiB、单条五分钟、32 个已接收任务及 120 秒处理期限。`requestTimeoutSeconds`、`maximumSeconds`、`queueLimit` 和适配器 `mediaTimeoutMs` 均可配置；适配器超时应覆盖预期排队及处理时间。成功和失败后清理临时解码文件；原件及完成的转写保留在来源会话中。

媒体 API 返回本机文件名时，将明确的 NapCat 下载／缓存目录配置到 `application.services.napcat.mediaRoots`。不在这些真实目录内的文件会被拒绝。HTTPS 下载接受原生 QQ 域名 `multimedia.nt.qq.com.cn`，以及 `qq.com`、`qpic.cn`、`gtimg.cn` 及其子域名；每次重定向均重新检查。下载大小沿用控制器附件限制。下载失败标记在对应消息段，相邻文字仍可使用。

<a id="gpu-lifecycle"></a>
## GPU 生命周期

单个工作进程执行 CUDA 识别，按需加载并在空闲五分钟后退出。状态轮询不加载模型；服务不静默切换 CPU。确认旧进程退出后才创建新进程。

GPU 高压沿用向量服务策略：三秒增长 512 MiB、显存占用 90%，或 ASR 无计算时利用率连续五秒达到 90%。加载阶段样本不参与判断。已接收任务完成后，在队列清空时卸载；新请求即使仍处于高压也可重新加载。`idleSeconds`、`pressureGrowthMiB`、`pressureGrowthSeconds`、`pressureMemoryRatio`、`pressureUtilization` 及 `pressureUtilizationSeconds` 控制这些阈值。监控失败持续可见，空闲卸载继续工作。

<a id="replies-and-recovery"></a>
## 回复与恢复

私聊中，回复批次实际开始 Chat 推理后，贯穿生成、重试与投递阶段，通过 NapCat `set_input_status` 显示输入状态。每五秒刷新一次，任务结束、取消或适配器停止时清除。此接口仅支持私聊，群聊任务不会发送私聊输入状态。`/api/adapters/qq/config` 中 `typingEnabled` 默认为 `true`，`typingPollMs`、`typingRefreshMs` 和 `typingTimeoutMs` 分别默认为 500、5,000 和 3,000 毫秒。输入状态为临时状态：失败只记录审计，不阻塞聊天；断线后停止刷新，重连后根据当前任务重新计算，不重放持久投递。接收方 QQ 客户端决定其具体显示效果。

QQ 私聊最终响应使用 `qq-reply-v1`，新群聊响应使用 `qq-reply-v2`，均按顺序包含文字、图片附件 ID 和 QQ 表情 ID。启用事件记忆时，此对象放入现有记忆信封的 `reply` 字段；历史文字回复仍可读取。图片必须属于当前会话及保留窗口；发送前验证整批内容。不挂载搜图或外部图库。普通回复消息段不接受音频；发出语音使用 `send_voice`。

### 群聊引用与 @

每次新群聊最终响应在 `brief`、`messages` 同级填写必需的布尔字段 `replyToTrigger`：

```json
{"version":"qq-reply-v2","brief":"回应对方","replyToTrigger":true,"messages":[{"segments":[{"type":"text","text":"第一条消息"}]},{"segments":[{"type":"text","text":"第二条消息"}]}]}
```

模型按语境决定是否引用并 @，不受来讯是否 @ bot 限制。模型只填写布尔开关，原消息 ID 和发送者由控制器管理。字段缺失、不是布尔值或消息段非法时，发送前拒绝整批回复。

Laya 准入完成后，控制器在本轮获准并参与这次 Chat 调用的消息中，按接收顺序冻结最新一条。模型回复目标提示与实际投递共用该目标；被拒绝的消息以及生成期间新到的消息不能替换目标。主动发言或没有可引用平台消息 ID 的通知没有目标，实际投递不引用也不 @。

实际选择为 true 时，仅消息下标 0 添加原生 `reply` 段、指向原发送者的 `at` 段，以及原内容前的一个 ASCII 空格；首条以图片或 QQ 表情开头时也遵守此规则。false 时所有气泡均不带此前缀。发送前控制器核对目标所属会话、发送者和撤回状态。完整消息段先持久保存，再发出；确认成功后保留在聊天历史中。

重试和重启续发保留冻结目标及原始消息下标，从第二个气泡继续时不会再次引用或 @。冻结的旧任务保留原协议；旧投递批次按已保存的标记仅在消息下标 0 添加 @ 和空格，不新增引用。私聊及独立语音保持原有投递方式。本协议不新增配置或数据库表，不改写历史消息及已提交的 Session 世代。

显式私聊／群聊戳一戳使用调用方的幂等标识和持久操作回执；成功不需要伪造消息 ID。适配器提供此能力，不附加自动回戳策略。QQ 管理历史为只读，浏览器不能冒充 QQ 参与者编写消息。

每条来讯在异步媒体处理前持久保存，已完成消息段设有检查点，重启保留顺序及选择结果。接收回执与标准化消息在同一事务提交。已确认发送不重放；明确拒绝记为失败，缺失回执记为结果未知并等待检查。[升级指南](../migrations/v1.0.0.zh.md)说明 SQLite 迁移。[适配器管理](adapters.zh.md)负责会话管理，[事件记忆](event-memory.zh.md)负责记忆权限。

发出的日语语音使用平台无关的[语音工具与服务](../../services/tts/README.zh.md)。QQ 检查 `can_send_record`，发送独立原生语音，并将合成输入直接保存在语音标记中；ASR 仅处理收到的录音。

## 开发说明

回环 WebSocket 测试不联系 QQ。ASR 冒烟使用已安装 CUDA 服务及官方模型样本，两者均不能代表真实 QQ 语音转换或投递；后者需要指定测试私聊和群。

[语义判断与主动交流](semantic-behavior.zh.md)统一定义回应准入、主动机会、睡眠和服务降级。

输入状态仅在回复批次首次获调度并实际发起聊天模型网关调用时开始。Laya 判断、消息合并、上下文准备及首次模型排队期间不显示。已开始批次在续调、重试及投递期间保持，其他排队批次不能延长它。开始标记属于进程内临时状态，重启后丢弃。后台摘要和记忆调用不能触发。
