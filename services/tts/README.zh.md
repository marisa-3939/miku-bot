---
kind: reference
description: "安装并管理固定日语 Higgs 语音、显存与内存压力退让。"
---

# 日语语音服务

[English](README.md) | 中文

## 摘要

通过 `send_voice` 使用固定 Miku 参考声音发送日语回复。QQ 发送原生语音；内部会话展示音频播放器和合成文本。采样配置位于“工具 → 日语语音”，独立本机服务由“总览”管理。

## 目录

- [安装](#install)
- [工具与投递](#delivery)
- [资源策略](#resources)
- [API 与验证](#verification)

<a id="install"></a>
## 安装

安装器需要已提供的原生缓存实验端、固定版本 CUDA 12.6 引擎与 Q4_K_M 资产、Python 3.12 和固定参考录音。以下本机安装示例在仓库根目录执行：

```powershell
& 'C:\Higgs\.venv-native\Scripts\python.exe' services/tts/provision.py --runtime C:\Miku\runtime --source C:\Higgs --reference C:\Voices\reference.mp3
```

安装器校验模型和 DLL 的 SHA256，将运行资产复制到 `tools/higgs-tts`，创建隔离环境及凭据，并写入 `config/higgs-tts.json` 和 `config/higgs-tts.service.json`。将后者对象合入 `application.services.tts`，再通过现有控制器启动器重启。运行时不导入实验 WebUI。参考预处理在短时 CPU 子进程中完成，推理进程不导入 PyTorch。

固定源文件为 `D:\dev\miku_voice\station_sounds_miku.mp3`，预处理将完整录音保存为单声道 24 kHz PCM。参考文本为：

> 浜松へようこそ。ここは、音楽の街。そして、ボーカロイドが生まれた場所。音楽と関わりの深いこの街を、ゆっくり楽しんでいってね。

采样默认值为 temperature 0.8、top_k 30、top_p 0.8、max_tokens 1024、do_sample true。种子 -1 表示每次随机，0 至 4294967295 的整数表示固定种子。每次调用冻结当前工具配置，暂不开放情感控制。

<a id="delivery"></a>
## 工具与投递

[按需工具协议](../../docs/features/tools.zh.md) 最初只提供名称和简述。单语音回复使用两次模型请求：选择，然后原生 `send_voice` 调用。同时选择 A、B、语音时延后语音：第二次执行 A/B，第三次接收结果和完整语音说明。语音独占最终调用。须额外保留一次明确失败后的文字回复额度，额度不足时在产生效果前拒绝选择。

`text` 只包含一句可直接朗读的日语，不附翻译、旁白或情感标签。冻结回复启用自动定时标签时，必须在 `text` 旁提供 `nextTimer:{interval,motivation}`。标签沿用已有枚举，不朗读，仅在确认交付的结算中安排下一次机会。失败后的文字回复提供自己的标签。

会话所有者提供平台无关的音频能力和持久化投递。QQ 在合成前及发送前检查 `can_send_record`，发送独立 `record`，不混入文字或 @。仅允许控制器生成且属于本会话的 WAV 附件。内部投递在本地提交。成功后直接结束智能体执行，不再请求模型。明确未送达允许一次文字回复；确认结果不明时停止后续工作，不自动重发。

语音记录沿用 `record`，保存 attachmentId、status ready、language ja 和精确合成输入文本，不调用 ASR。现有上下文与记忆投影保留语音标记。采样和投递证据关联到会话，普通历史和媒体沿用现有永久保存策略。

共享工具协议在选择、原生调用及结果续轮中保留提供方的 `reasoning_content`。请求原生调用时发生的提供方拒绝位于合成和平台投递之前，完整拒绝响应保存在控制器请求证据中。schema 37 仅修正完整匹配已知“没有音频输出”旧默认文案的已保存内置块；见[迁移与验证](../../docs/migrations/tool-reasoning.zh.md)。

<a id="resources"></a>
## 资源策略

一个工作进程持有一个原生 CUDA 引擎。`gpu_pressure.py` 提供 ASR、向量服务共用的显存占用、增长和持续利用率检测。GPU 默认阈值为显存 90%、3 秒增长 512 MiB，或空闲时利用率连续 5 秒达到 90%。休眠和完全卸载后继续监测；GPU 遥测不可用时拒绝新任务，模型层不在 CPU 执行。

压力出现时冻结已进入可用 GPU 实例的队列，完成该批后休眠，后来的请求不能延长排空。新高压请求最多等待 20 秒及监测调度延迟；压力下降后可执行，任何重载仍须重新检查当前压力。过期请求失败，不加载模型。队列默认上限 32，总请求期限 120 秒。

压力或空闲 300 秒后释放 GPU 资源，最多保留 3 GiB 内存缓存，其中预留 16 MiB 给参考元数据。未缓存张量从磁盘重读。内存使用率达到 90% 或可用不足 4 GiB 时完全退出工作进程。回拷前还计算预计新增缓存，余量不足时跳过内存缓存。磁盘资产与音色预处理保留，单纯压力恢复不会重载权重。

总览展示驻留位置、队列、压力等待、缓存字节和故障。配置路径、资源阈值、上限及凭据由服务部署设置管理。停止时取消排队及在途任务并确认进程退出。控制器取消会等待服务确认，无法确认的清理状态持续显示为服务错误。

<a id="verification"></a>
## API 与验证

API 默认监听回环端口 31885，要求私有 bearer token。`GET /status` 不加载权重。`POST /v1/audio/speech` 接收 `{requestId,text,inference}`，返回完整 `audio/wav` 字节，或带 HTTP 失败状态的 `{error:"TTS_..."}`。inference 对象包含上述六项工具设置，模型及工具 JSON 不能选择本地路径。`POST /v1/audio/speech/cancel` 接收 `{requestId}` 并等待匹配任务结算；`POST /shutdown` 关闭接入及所属进程。

`test_server.py` 使用所属测试资源覆盖压力期限、恢复、冻结队列、内存预检与完全卸载、取消、遥测故障和输入拒绝。`smoke.py --config <installed-config> --report-directory <absolute-directory>` 验证真实 CUDA 合成、固定种子恢复一致性和完全卸载；通过真实遥测及注入阈值验证二十秒拒绝，报告明确标记注入。

控制器语音测试和独立录制回放 验证两次请求成功、延后三次请求成功、文字降级、定时标签结算及智能体执行结束。[语音 Session 回放](../../tests/controller/recorded-replay.spec.ts) 使用选定 JSONL 中的模型响应并比较持久化输出。QQ 回环测试验证协议行为，真实 QQ 接收及人声音色相似度需要单独试听证据。

## 开发说明

原生缓存 ABI 固定到已提供的实验版本。模型、引擎及标准化参考指纹保持配套，更换后参考缓存失效。文本、采样和未来的表达控制保持独立输入。
