# Laya choice service

English | [中文](README.zh.md)

The authenticated loopback service returns quality and intent probability maps plus the expected quiet delay. The controller owns scores and reply admission. All judgments run on CUDA; CPU memory is only a weight cache.

## Residency and pressure

One supervisor owns a serial judgment queue and a disposable Python worker. Residency is `gpu`, `ram` or `unloaded`; transitions include loading and suspending. GPU pressure freezes the already admitted cohort, drains that cohort, then moves weights to RAM. Later arrivals cannot extend the cohort. New pressured work waits at most 20 seconds plus monitor scheduling latency, within the total 120-second request deadline. Missing telemetry rejects new work. Health checks and resource recovery never preload weights.

GPU thresholds match TTS: 90% memory occupancy, 512 MiB growth within 3 seconds, or utilization at least 90% for 5 seconds while this service is not computing. After pressure or 300 idle seconds, RAM suspension retains the Python process, imports, tokenizer and CPU weights. CUDA tensors, autocast copies, cuBLAS workspaces and allocator cache are released; the CUDA context itself can remain. Restoration moves the existing model back to CUDA without re-importing or reading all weights from disk.

The RAM budget defaults to 3 GiB. Preflight accounts for actual parameter/buffer storage and the proposed CPU copy. RAM usage at least 90% or available memory below 4 GiB fully evicts the worker; insufficient preflight headroom skips caching. Failed release remains visible and unconfirmed worker exit is never reported as a successful unload. GPU execution guards reject silent CPU fallback after an OOM.

## Installation and API

`provision.py --runtime <absolute-directory>` installs the pinned multilingual weights, worker, supervisor and shared GPU pressure observer. Dependencies include `psutil` for RAM telemetry. Existing `lifecycleFile` configuration is accepted for compatibility but is no longer executed; Laya does not import the ASR lifecycle.

Deployment configuration owns GPU/RAM thresholds, cache budget, queue limit (32), pressure wait (20 seconds), idle time (300 seconds), request deadline (120 seconds), paths and private bearer token. `read_config` rejects malformed limits and paths. Old configuration files receive these defaults without altering model or credential selection.

- `GET /status`: residency, transitions, queue/pressure wait, GPU/RAM telemetry, cache bytes, errors and last total latency; never loads the model.
- `POST /v1/judge`: the existing `{instruction,current,history,summary,maxTokens,options}` body, with an optional `requestId`. The controller always supplies a fresh ID.
- `POST /v1/judge/cancel`: `{requestId}`; returns confirmed settlement after matching queued/active work stops.
- `POST /shutdown`: `{}`; closes admission, cancels owned work and confirms worker exit.

The result retains quality/intent distributions, `quietMs` (0–5000), and full private inference evidence. `evidence.milliseconds` still measures prediction. `evidence.timings` separates `queueMs`, `coldLoadMs`, `restoreMs`, `preprocessMs`, `predictMs` and `totalMs`. Token budgeting retains the complete current batch and all three questions, then recent history and summary. Oversized current input/options fail instead of being silently truncated.

## Verification

Run `python -m pytest services/laya` and the existing TTS tests alongside the existing TTS regression tests. CPU fixtures cover residency, RAM preflight/eviction, fixed pressure cohorts, bounded waits, recovery, cancellation, telemetry loss and GPU-only guards.

`smoke.py --config <installed-config> --inputs <private-input-array.json> --report <private-report.json>` runs three isolated CUDA rounds: cold load, hot request, RAM suspension/restoration, equivalent probabilities and confirmed exit. It checks restored first-response median below 5 seconds and at least three times faster than cold load. Resource thresholds/idle time are injected and labeled in the report. `--pressure-only` verifies the real twenty-second pressure rejection without loading weights. These process-cold measurements do not clear the Windows file cache and do not establish production QQ delivery. Keep reports, inputs and model assets private.

The [layered-context reference](../../docs/features/chat-context.md) owns asynchronous window-refresh analysis, prefix reuse and next-turn rollover. [Semantic behavior](../../docs/features/semantic-behavior.md) owns quiet-turn admission and failure behavior.
