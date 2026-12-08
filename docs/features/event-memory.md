---
kind: reference
description: "Manage source-attributed event memory, verified account links and local memory services."
---

# Event memory and local services

English | [中文](event-memory.zh.md)

## Summary

Open Memory in the dashboard to inspect event libraries, source messages, links, revisions and sealed summary tasks. Production memory is shared across verified platform identities. Every internal debug conversation has an independent library. Conversation summaries remain the medium-term context; long-term events enter a reply only through a memory search tool. [Person summaries](person-memory.md) independently provide relationship context across conversations; the knowledge library and social-platform ingestion remain outside this delivery.

## Table of Contents

- [Events and access](#events-and-access)
- [Summaries and cooling](#summaries-and-cooling)
- [Retrieval and identity](#retrieval-and-identity)
- [Local services](#local-services)
- [Administration API](#administration-api)

<a id="events-and-access"></a>

## Events and access

Events retain titles, tags, facts, feelings expressed in the original chat, feelings on reflection, occurrence times, original platform accounts, source message references, revisions and heat. Plans and reported experiences remain attributed to their speakers. Related events form chains; duplicate events may merge while predecessor IDs retain a successor reference. Withdrawal removes a memory from retrieval and consolidation while preserving its revisions and original chat. Freezing preserves retrieval and removes the event from consolidation.

Owner private conversations may search the entire production library. Other private conversations may search private sources belonging to their verified person. Groups may search only their current group, including when the owner asks. Debug namespaces share neither accounts nor events with production. Account remapping invalidates previously prepared reply permissions. Cross-source links contain IDs rather than copied private text; result rendering filters inaccessible links.

The Memory page edits title, tags and the three text fields with optimistic revisions and supports freezing, thawing to heat 2 and withdrawal. Clearing or deleting a debug conversation removes its library and schedules vector tombstones. Ordinary conversation clearing does not remove production events.

<a id="summaries-and-cooling"></a>

## Summaries and cooling

Window refresh now publishes durable analysis groups beside Chat, with up to five global analysis requests. Successful extraction commits normally; group freezing preserves completed results and stops unfinished automatic retries. Source permissions, cursors and accounting remain independently checked. [Layered context](chat-context.md) defines next-turn rollover and exceptional context gaps. `GET /api/memory/refresh-groups` returns bounded, content-free status; `POST /api/memory/refresh-retry` with `{id}` routes unfinished recovery through the same group owner used at startup and maintenance.

Event extraction preserves the character prefix and explicitly switches to summary mode after the historical messages. Only the current scene’s recording policy is included. Facts and feelings expressed at the time need historical evidence; reflections never establish past facts or another participant’s thoughts.

Event extraction runs with full-window refreshes and after five quiet days with unsummarized messages. It carries the preceding extraction's events after the frozen context and permits edits or withdrawal only of those events. New events need newly summarized source messages. Retained overlap is context, not new evidence. Initial extraction starts at the current retained window rather than scanning all historical chat.

Owner private chat admits ordinary daily experiences; other private chat requires important events. Social scenes are stricter and group scenes strictest. Social adapters are reserved for later integration. At `/dashboard#models`, extraction, consolidation and the two summary stages each select an independent effort and optionally override the Chat model. The Memory page links to this single configuration owner.

Consolidation runs every five days after due quiet summaries. Fewer than five changed active events postpone cooling and retain the unprocessed change cursor. Bounded batches preserve source isolation; separate descriptor batches can connect related events across sources without copying their text. Only new factual follow-ups, corrections or substantive merges count as hits. Each captured event cools once: misses lose 1; hits above 2 lose 1; hits at 1 or 2 retain heat. Zero freezes an event. Missed downtime intervals never cause repeated catch-up cooling.

Failed extraction batches retain explicit source-range gaps while later batches continue. Open gaps hold the conversation’s event heat. Successful recovery closes its gap without moving newer success or scheduling positions backward. Format retries include the previous output and controlled validation feedback. Legacy extraction recovery creates a linked protocol-2 task using the frozen history and the current extraction instructions; original task evidence remains unchanged.

Background inference uses the existing initial attempt and three retries at 10, 30 and 60 seconds after first failure. Exhaustion seals the frozen input, model binding and attempt evidence in Memory. Manual retry preserves the input and creates a new attempt identity. Conversation gaps hold affected event heat; failed consolidation commits no cooling. Normal chat may continue.

<a id="retrieval-and-identity"></a>

## Retrieval and identity

The first `search_memory` invocation uses ICU-segmented SQLite FTS5 fuzzy text retrieval with optional exact account and time filters, returning up to three authorized events. After its result is saved, owner-private chat can reuse the loaded tool directly for tag-vector retrieval that excludes first-stage results. Selection, fuzzy retrieval, optional vector retrieval and the final reply share four model requests. Other scenes share three requests and allow one fuzzy search. The last request requires a final reply. Direct answers and explicit silence are normal outcomes.

Final responses use the internal `miku-memory-v1` envelope with the existing reply under `reply` and backend-only `memoryActions.thaw`. Historical reply formats remain readable. Thaw decisions may name only retrieved event IDs; the controller checks their captured revisions, applies the decisions once after the complete reply is acknowledged, and restores heat 2. Reading an event alone does not thaw it. Search results remain in the current native tool history rather than becoming a permanent automatic prompt layer.

Identity requests require exact platform account IDs already observed by the bot. The target account receives a private request identifying the source account; explicit natural-language acceptance from that original account confirms it. Ambiguous or expired consent never merges people. Requests expire after 24 hours by default; owner accounts cannot be claimed and are changed only in adapter settings. Account unlinking preserves original source identities and recomputes private-memory access.

<a id="local-services"></a>

## Local services

Overview reports separate process, login, OneBot and model states. Services restore their persisted start/stop choice. View Output opens a bounded read-only stdout/stderr panel; closing it stops browser log polling. Credentials stay in local files and are filtered from output. The adapter page owns QQ owner account and enabled groups. QQ accepts friend private messages and explicitly enabled groups; [semantic behavior](semantic-behavior.md) owns admission for every message, including mentions. Rejected messages remain context material. QQ media and notices follow the [QQ adapter reference](qq-adapter.md). Uncertain sends are not replayed.

The vector API uses a private Python environment, SQLite and sqlite-vec, and an owned CUDA llama.cpp subprocess. `python services/memory/provision.py --runtime C:/Miku/runtime` installs pinned official artifacts, quantizes official Qwen3-Embedding-0.6B F16 to Q5_K_M, and writes `config/memory-vectors.service.json`. Merge that service specification into `application.services.vectors` in the controller configuration before restart. The model manifest records hashes and quantizer version. The service binds loopback and requires a private bearer token.

Tag documents use last-token pooling and 1024-dimensional normalized vectors. Model hash and tag-template version identify each index generation; event IDs and revisions are filtered before ranking and rechecked by the controller. The durable index outbox retries failures. A model/template change requires reindexing current events; stale generations do not appear as current matches.

The model loads on demand and exits after five idle minutes with no queued work. GPU pressure uses configurable whole-card measurements: 512 MiB growth within three seconds, 90% memory occupancy, or five seconds of 90% utilization while this service is not computing. Loading samples are excluded. Accepted work finishes before pressure unload; a new request still loads the GPU worker under pressure. There is no silent CPU substitution. Windows WDDM does not supply reliable per-process GPU memory attribution.

<a id="administration-api"></a>

## Administration API

Same-origin JSON mutations use `/api/memory/{edit,retry,config}`, `/api/identities/{unlink,revoke}` and `/api/services/{control,login}`. Reads include `/api/memory/{namespaces,events,event,tasks,task,config,models}`, `/api/identities`, `/api/services` and `/api/services/logs`. Event edits require the displayed revision. Task detail contains private frozen material and is loaded on demand. Service controls select only installed service IDs and never accept shell commands. `/api/services/shutdown` acknowledges a controller stop before draining owned services and closing the listener.

## Dev Note

Run the controller event-memory tests and `memory-service/smoke.py` with the installed private Python interpreter. The real-vector smoke uses a disposable index and verifies semantic ranking, exclusion, revision filtering and unloading; its pressure threshold is injected while GPU telemetry remains real. It does not establish real QQ delivery, identity consent or production restart acceptance.

[Semantic and proactive behavior](semantic-behavior.md) owns reply admission, autonomous opportunities, sleep and service degradation.
