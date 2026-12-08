---
kind: reference
description: "Platform-classified sticker matching, immutable message projections and background descriptions."
---

# Sticker descriptions and matching

English | [中文](sticker-cache.zh.md)

## Summary

Only adapter-classified stickers enter the shared cache. Ordinary pictures and unknown classifications retain their image input. A new sticker keeps its image while standalone analysis runs; later occurrences reuse a completed description. Existing occurrences never change when analysis finishes.

## Matching and isolation

`Segment.data.mediaKind` is `image`, `sticker` or `unknown`. Adapters declare `stickerClassification` and derive classifications from native platform metadata, without guessing from dimensions or filenames. QQ maps `sub_type=1` to stickers and `0` to pictures; missing or unsupported values are unknown. Native QQ faces remain separate ID/name segments.

The controller hashes original bytes with SHA-256. An existing file alias reuses its entry without OCR or another vision request. Static misses compare 64-bit pHash candidates, then verify 256-bit pHash and PP-OCRv6 Small text. Coarse matches still require text verification because small text edits can leave pHash almost unchanged. A fine match can also recover an image missed by the coarse hash. Only one unambiguous representative with matching reliable text qualifies; matched variants become SHA aliases, never new representatives in a similarity chain.

`stickerCache` settings default to enabled, coarse distance 4, fine distance 12 and minimum OCR line confidence 0.90. These conservative defaults do not guarantee matching severely degraded pictures. OCR must account for every detected line. Text comparison uses NFC and whitespace normalization while preserving characters, order, digits, punctuation and case. Missing, incomplete or uncertain recognition prevents fuzzy reuse. Animated images use SHA only, and their descriptions disclose the static preview.

Production conversations share namespace `main`; each debug conversation has its own namespace. Descriptions contain only image-derived information, with no conversation history, participant identities or relationship context. Reuse does not expose the representative attachment: reading and sending still require the current occurrence's conversation-owned handle.

<a id="frozen-input-and-analysis"></a>
## Frozen input and analysis

Each new occurrence durably chooses image or description before inference. A pending description keeps the image; completion affects only later occurrences. Rebuilding a window or restarting preserves this choice. Older history has no automatic scan or analysis. A converted occurrence explicitly says it was a sticker converted into text, includes the description and visible text, and retains its current attachment handle. Original media remains stored permanently.

`chatInference.stickerAnalysis` follows Chat's model by default and supports a separate image-capable model and reasoning choice. The functional prompt catalog owns the fixed output instructions and separately editable description policy. Requests contain a stable instruction prefix, OCR material and the image last; they contain no chat history. Results require JSON fields `description`, `visibleText` and `uncertainty`. Defaults limit descriptions and uncertainty to 256 Unicode characters, visible text to 1024 characters and output to 1024 tokens. Confident OCR must agree with the returned text. Editing a prompt or model affects new work without automatically reanalyzing the cache.

The controller persists one analysis job per entry, freezes its model and request, records complete requests/responses and provider usage, and uses existing bounded retries. Failed image features preserve the original and permit exact-only caching; failed or unknown analysis never becomes a reusable description. Failed entries remain visible in the image service's Overview card and request/audit records. Repeated messages do not restart a failed job.

Chat replies and tool continuations retain an independent single-concurrency lane. Window refresh groups use up to five global analysis slots; ordinary sticker analysis and maintenance occupy at most one analysis slot. Groups share admission fairly; retry delays and dependency waits hold no model permit. Refresh does not block Chat: completed or frozen groups roll over on the next new Chat turn. Credentials, quota observations and accounting remain shared. Cancellation and shutdown settle owned work before SQLite closes.

## Storage and operations

Controller schema 30 retains entries, SHA variants and immutable occurrence decisions without rewriting history or released DSH Session generations. Normal cache data is permanent. Debug deletion first settles its analysis, removes private cache and request bodies, and preserves content-free accounting. Clearing a source or disabling its adapter cancels source-owned analysis; completed production entries remain available.

Install and configure the [CPU image service](../../services/image/README.md), then check its health and the model selection. The [upgrade guide](../migrations/v1.0.0.md) owns backup, deployment and recovery. Provider cache hits are measured, not promised; inspect actual usage and retained request evidence.
