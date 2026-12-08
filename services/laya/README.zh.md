# Laya 选择判断服务

[English](README.md) | 中文

认证的本机 API 返回内容质量、回复意图概率及期望静默时长。控制器负责打分和回复准入。所有判断都在 CUDA 执行；CPU 内存仅作为权重缓存。

## 驻留与压力

一个监督器拥有串行判断队列和可回收 Python 工作进程。驻留为 `gpu`、`ram` 或 `unloaded`，另报告加载、挂起等切换阶段。GPU 压力出现时冻结已经准入的批次，排空该批次后转入内存，后续来讯不能扩大排空范围。新压力请求最多等待二十秒加监控调度误差，且总请求期限仍为 120 秒。遥测不可用时拒绝新工作；健康检查和压力恢复不主动加载权重。

GPU 阈值与 TTS 相同：显存占用 90%、三秒内增长 512 MiB，或非自身计算期间利用率至少 90% 持续五秒。压力或空闲 300 秒后保留 Python 进程、依赖、tokenizer 和 CPU 权重，释放 CUDA 张量、自动混合精度副本、cuBLAS 工作区与分配器缓存；CUDA 上下文本身可能仍占用显存。恢复时把现有模型搬回 CUDA，避免重复导入和从磁盘完整加载。

RAM 缓存预算默认 3 GiB。预检计算参数／缓冲区实际存储和拟新增 CPU 副本。内存使用率至少 90% 或可用内存不足 4 GiB 时完全退出工作进程；复制空间不足则跳过缓存。释放失败保持可见，不能把未确认的进程退出报告为卸载成功。GPU 执行保护阻止 OOM 后静默回退 CPU 推理。

## 安装与接口

`provision.py --runtime <绝对目录>` 安装固定版本多语言模型、worker、监督器和共用 GPU 压力观察器。新增 `psutil` 用于 RAM 遥测。兼容读取旧配置的 `lifecycleFile` 字段，但不再执行它，Laya 不再导入 ASR 生命周期。

部署配置拥有 GPU／RAM 阈值、缓存预算、队列上限（32）、压力等待（二十秒）、空闲时间（300 秒）、请求期限（120 秒）、路径与私有令牌。`read_config` 拒绝非法限制及路径。旧配置自动使用新增默认值，模型和凭据选择保持原值。

- `GET /status`：驻留、切换阶段、队列／压力等待、GPU／RAM 遥测、缓存大小、失败与最近总耗时，不加载模型。
- `POST /v1/judge`：沿用 `{instruction,current,history,summary,maxTokens,options}`，新增可选 `requestId`；控制器始终提供新 ID。
- `POST /v1/judge/cancel`：`{requestId}`，确认对应排队／活动请求停止后返回结算确认。
- `POST /shutdown`：`{}`，停止准入、取消所属工作并确认工作进程退出。

结果保留质量／意图概率、`quietMs`（0–5000）及完整私有推理证据。`evidence.milliseconds` 仍表示预测耗时；`evidence.timings` 区分 `queueMs`、`coldLoadMs`、`restoreMs`、`preprocessMs`、`predictMs` 和 `totalMs`。Token 预算先保留完整当前批次和三道问题，再保留近期历史和摘要；超长当前内容／选项明确失败，不静默截断。

## 验证

运行 `python -m pytest services/laya`，并运行现有 TTS 回归测试。CPU 夹具覆盖驻留、内存预检／完全卸载、固定压力批次、有限等待、恢复、取消、遥测丢失和 GPU-only 保护。

`smoke.py --config <安装配置> --inputs <私有输入数组.json> --report <私有报告.json>` 在独立端口执行三轮真实 CUDA：冷加载、热请求、内存挂起／恢复、概率一致和确认退出。验收目标为内存恢复后首次响应中位数低于五秒，且比冷加载至少快三倍。注入的资源阈值和空闲时长在报告中标记。`--pressure-only` 验证真实二十秒压力拒绝且不加载权重。进程冷启动测量不清除 Windows 文件缓存，也不证明正式 QQ 投递。输入、报告和模型资源保持私有。

[分层上下文](../../docs/features/chat-context.zh.md)定义异步刷新分析、缓存前缀复用和下一轮切换；[语义行为](../../docs/features/semantic-behavior.zh.md)定义静默轮次准入和失败处理。
