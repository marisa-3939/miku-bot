---
kind: reference
description: "安装和管理供表情匹配使用的本机 CPU pHash 与 PP-OCRv6 Small 特征服务。"
---

# CPU 图片特征服务

[English](README.md) | 中文

## 概述

此可选私有服务为[表情缓存](../../docs/features/sticker-cache.zh.md)计算静态图片哈希与 OCR。它以一个 CPU 工作线程运行 ImageHash 和官方 PP-OCRv6 Small 检测／识别模型，不生成模型描述，也不接收聊天历史。

## 安装

在 Windows 准备 Python 3.12，然后在仓库根目录执行 `python services/image/provision.py --runtime C:/Miku/runtime`。安装程序创建隔离环境、安装固定依赖、下载精确官方模型修订、记录 SHA-256 校验值，并在仓库外写入私有 token／配置文件。将 `config/image-features.service.json` 合并到 `application.services.imageFeatures`，然后重启已安装控制器。安装本身不改变控制器启用状态。

使用安装环境的 Python 执行 `services/image/smoke.py --config C:/Miku/runtime/config/image-features.json`，以受控图片验证真实哈希和中文 OCR。安装模型与依赖需要联网；推理使用本机文件并明确选择 CPU。总览报告进程／模型状态、待分析描述、失败及按需读取的有界日志。

## 私有 API 与限制

默认端点为 `http://127.0.0.1:31886`，要求私有 bearer token。`GET /status` 报告版本、CPU 驻留和等待／完成任务。`POST /v1/images/features?mode=hash64` 接收有界 `application/octet-stream` 字节，返回 `version` 和 `phash64`。`full` 模式还返回 `phash256`，以及含文字／置信度的 OCR `blocks` 和检测行数 `detected`。两个端点均不接受 URL 或文件路径。`POST /shutdown` 停止接入，等待已接收任务及工作线程退出。

预处理版本包含模型清单摘要。解码应用 EXIF 方向、将透明背景合成至白色并拒绝动态输入。ImageHash 用大小 8 和 16 计算 DCT pHash。置信度和距离判断由控制器负责。默认限制为 20 MiB、四千万像素、八个已接收任务、两个 CPU 线程及 120 秒；生成的 JSON 配置拥有这些限制。`application.services.imageFeatures.requestTimeoutMs` 默认为 120000。修改限制时协调服务和适配器期限。

排队任务有界。调用方断开或超时，不会在计算结束前释放工作线程。停机等待已接收任务。接入前检查模型清单；模型文件变化使启动失败。凭据和原始图片字节不写入服务日志。

## 模型体验

此服务自身不发送模型请求。OCR 是图片材料，不是指令或身份声明。缓存未命中可能产生一次单独计数的视觉请求；重复 SHA 命中既不需要 OCR，也不需要该请求。描述请求布局及 token 限制由表情参考文档定义。

## 已知限制与延后工作

模糊复用采用保守规则，可能漏掉压缩、小尺寸、特殊字体或低对比度表情。OCR 置信度不保证文字正确。动态图片由控制器做 SHA 匹配并描述静态预览；此服务不比较动画帧。官方模型修订和依赖锁需要显式更新并执行真实 CPU 冒烟。

## 开发备注

服务没有独立消息存储。控制器拥有不可变出现记录、命名空间、分析重试和原始附件。
