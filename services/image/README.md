---
kind: reference
description: "Install and supervise local CPU pHash and PP-OCRv6 Small features for sticker matching."
---

# CPU image feature service

English | [中文](README.zh.md)

## Summary

This optional private service computes static image hashes and OCR for the [sticker cache](../../docs/features/sticker-cache.md). It runs one CPU worker with ImageHash and official PP-OCRv6 Small detection/recognition models. It does not generate model descriptions or receive conversation history.

## Installation

Use Python 3.12 on Windows and run `python services/image/provision.py --runtime C:/Miku/runtime` from the repository root. Provisioning creates an isolated environment, installs pinned dependencies, downloads exact official model revisions, records SHA-256 checksums, and writes private token/config files outside the repository. Merge `config/image-features.service.json` into `application.services.imageFeatures`, then restart the installed controller. Installation alone does not change controller enablement.

Run the installed environment's Python with `services/image/smoke.py --config C:/Miku/runtime/config/image-features.json` to verify real hashes and Chinese OCR on controlled images. Model and dependency installation needs network access; inference uses local files and explicitly selects CPU. Overview reports process/model state, pending descriptions, failures and bounded on-demand logs.

## Private API and limits

The default endpoint is `http://127.0.0.1:31886`, protected by its private bearer token. `GET /status` reports version, CPU residency and pending/completed work. `POST /v1/images/features?mode=hash64` accepts bounded `application/octet-stream` bytes and returns `version` and `phash64`. Mode `full` also returns `phash256` and OCR `blocks` with text/confidence plus `detected` line count. Neither endpoint accepts URLs or filesystem paths. `POST /shutdown` stops admission and waits for accepted work and worker exit.

The preprocessing version includes the model manifest digest. Decoding applies EXIF orientation, composites transparency onto white and rejects animated input. ImageHash computes DCT pHash with hash sizes 8 and 16. The controller, not the service, owns confidence and distance decisions. Defaults are 20 MiB, 40 million pixels, eight accepted jobs, two CPU threads and 120 seconds; the generated JSON config owns these limits. `application.services.imageFeatures.requestTimeoutMs` defaults to 120000. Coordinate service and adapter deadlines when changing limits.

Queued work is bounded. A disconnected or timed-out caller does not release the worker before its computation settles. Shutdown drains accepted work. The manifest is checked before admission; changed model files fail startup. Credentials and raw image bytes are not written to service logs.

## Model Experience

The service itself sends no model requests. Its OCR is image material, not an instruction or an identity assertion. Cache misses may cause one separately counted vision request; repeated SHA hits require neither OCR nor that request. Description request layout and token limits belong to the sticker reference.

## Known Limitations and Deferred Work

Fuzzy reuse is conservative and can miss compressed, tiny, unusual-font or low-contrast stickers. OCR confidence is not a guarantee of textual correctness. Animated images use controller-side SHA matching and a static preview description; this service does not compare animation frames. Official model revisions and the dependency lock require an explicit update and real CPU smoke.

## Dev Note

The service has no independent message store. The controller owns immutable occurrence decisions, namespaces, analysis retries and original attachments.
