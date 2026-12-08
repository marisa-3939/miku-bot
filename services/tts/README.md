---
kind: reference
description: "Install and operate fixed Japanese Higgs speech with GPU and RAM pressure relief."
---

# Japanese voice service

English | [中文](README.zh.md)

## Summary

Use `send_voice` to reply in Japanese with the fixed Miku reference voice. QQ sends a native voice message; internal conversations provide an audio player and the synthesis text. Sampling lives in Dashboard → Tools → Japanese voice. Overview controls the independent local service.

## Table of Contents

- [Install](#install)
- [Tool and delivery](#delivery)
- [Resource policy](#resources)
- [API and verification](#verification)

<a id="install"></a>
## Install

The installer requires the supplied native-cache experiment, its pinned CUDA 12.6 engine and Q4_K_M assets, Python 3.12 and the fixed reference recording. Run this local installation example from the repository root:

```powershell
& 'C:\Higgs\.venv-native\Scripts\python.exe' services/tts/provision.py --runtime C:\Miku\runtime --source C:\Higgs --reference C:\Voices\reference.mp3
```

The installer checks model and DLL SHA256 values, copies runtime assets into `tools/higgs-tts`, creates an isolated environment and credential, and writes `config/higgs-tts.json` plus `config/higgs-tts.service.json`. Merge the latter object into `application.services.tts` and restart through the existing controller launcher. It never imports the experimental WebUI at runtime. Reference preparation runs in a short-lived CPU process; the inference worker does not import PyTorch.

The fixed source is `D:\dev\miku_voice\station_sounds_miku.mp3`; preprocessing preserves the full recording as mono 24 kHz PCM. The reference transcript is:

> 浜松へようこそ。ここは、音楽の街。そして、ボーカロイドが生まれた場所。音楽と関わりの深いこの街を、ゆっくり楽しんでいってね。

Sampling defaults are temperature 0.8, top_k 30, top_p 0.8, max_tokens 1024 and do_sample true. Seed -1 generates a new random seed per request; integers from 0 through 4294967295 select a fixed seed. Each invocation freezes the current tool configuration. Emotion controls are not exposed.

<a id="delivery"></a>
## Tool and delivery

The [lazy tool protocol](../../docs/features/tools.md) advertises only the name and summary initially. A voice-only reply uses two model requests: selection, then the native `send_voice` call. Selecting A, B and voice defers voice: the second request executes A/B, and the third receives their results and the full voice instructions. Voice is the sole final call. Reserve one further request for a known-failure text fallback; insufficient budgets reject selection before effects.

`text` contains one directly readable Japanese utterance, without translations, narration or emotion tags. When the frozen reply uses automatic timer labels, `nextTimer:{interval,motivation}` is required beside `text`. These labels use the existing enums, remain unspoken, and arm the next opportunity only inside confirmed-delivery settlement. A text fallback supplies its own labels.

The conversation owner supplies platform-neutral audio capability and durable delivery. QQ checks `can_send_record` before synthesis and dispatch, and sends one standalone `record` without text or mentions. Only controller-generated, conversation-owned WAV attachments are accepted. Internal delivery commits locally. Success concludes the agent execution without another model request. A known non-delivery permits one text response; an unknown acknowledgement stops dependent work and is never automatically replayed.

Stored speech uses `record`, attachmentId, status ready, language ja and the exact synthesis input text. ASR is not called. Existing context and memory projections retain the voice marker. Sampling and delivery evidence remain associated with the conversation; ordinary history and media keep the existing permanent-retention policy.

The shared tool protocol preserves provider `reasoning_content` through selection, native calls and result continuations. A provider rejection while requesting the native call occurs before synthesis or platform delivery. Complete rejected responses remain available in controller request evidence. Schema 37 repairs only saved built-in defaults that exactly match the retired “no audio output” template; see [migration and verification](../../docs/migrations/tool-reasoning.md).

<a id="resources"></a>
## Resource policy

One worker owns one native CUDA engine. `gpu_pressure.py` supplies the same memory ratio, growth and sustained-utilization detection used by ASR and vectors. Default GPU thresholds are 90% memory, 512 MiB growth within 3 seconds, or idle utilization at least 90% for 5 seconds. Monitoring continues while suspended or unloaded. Missing GPU telemetry rejects new work. Model layers never execute on CPU.

Pressure freezes the queue already admitted to a usable GPU instance. That cohort completes before suspension; later arrivals cannot extend it. A new pressured request waits at most 20 seconds plus monitor scheduling latency. Pressure recovery permits execution, but any required reload still rechecks current pressure. An expired request fails without loading the model. Queue capacity defaults to 32 and the total request deadline to 120 seconds.

Pressure or 300 idle seconds releases GPU resources and retains at most 3 GiB of RAM cache, with 16 MiB reserved for reference metadata. Uncached tensors reload from disk. RAM usage at least 90% or available RAM below 4 GiB fully evicts the worker. Preflight also accounts for the proposed cache copy; insufficient headroom skips RAM caching. Disk assets and voice preparation survive eviction. Recovery alone does not reload weights.

Overview reports residency, queue, pressure wait, cache bytes and failures. Configuration paths, resource thresholds, limits and credentials belong to service deployment settings. Stopping cancels queued/active work and confirms worker exit. Controller cancellation waits for the service cancellation acknowledgement; an unconfirmed cleanup remains visible as a service error.

<a id="verification"></a>
## API and verification

The API listens on loopback port 31885 by default and requires the private bearer token. `GET /status` never loads weights. `POST /v1/audio/speech` accepts `{requestId,text,inference}` and returns complete `audio/wav` bytes, or `{error:"TTS_..."}` with an HTTP failure status. The inference object contains the six tool settings above; model/tool JSON cannot select local paths. `POST /v1/audio/speech/cancel` accepts `{requestId}` and settles matching work; `POST /shutdown` closes admission and owned processes.

`test_server.py` covers pressure deadlines, recovery, the frozen queue, RAM preflight/full eviction, cancellation, telemetry loss and wire rejection using owned fixtures. `smoke.py --config <installed-config> --report-directory <absolute-directory>` exercises real CUDA synthesis, fixed-seed restoration equality and full unloading; injected thresholds with real telemetry verify the twenty-second rejection. Its report labels those injections.

The controller voice tests and independent recorded replay verify two-request success, deferred three-request success, text fallback, timer settlement and native agent execution completion. The [voice Session replay](../../tests/controller/recorded-replay.spec.ts) uses its selected JSONL provider responses and compares persisted output. QQ loopback tests establish protocol behavior; actual QQ reception and human voice similarity require separate listening evidence.

## Dev Note

The native cache ABI is pinned to the supplied experiment. Keep model, engine and normalized-reference fingerprints paired; changing them invalidates reference caches. Text, sampling and future expression controls remain separate inputs.
