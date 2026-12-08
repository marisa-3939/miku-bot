# Cross-conversation continuity storage

[中文](continuity-memory.zh.md)

## Implementation status

Schema 31 introduces the **storage foundation only** for the cross-conversation memory design. It does not yet enable automatic extraction, inject memory into replies, change persona presets or expose dashboard controls. Existing chat behavior remains in place. The configuration schema is preparatory and defaults to disabled; it is not a saved runtime setting yet.

## Records and permissions

`ContinuityMemory.commit(namespace, batchId, operations)` validates a complete batch, checks source messages and namespace ownership, and commits current records and immutable revisions atomically. Each operation contains a complete value and the expected base revision. A reused batch ID returns the original result only for identical validated input. Conflicts reject the entire batch; the future extraction owner must reconcile against current state before retrying.

Values distinguish facts, episodes, topics, commitments, relationship state and mood; they retain epistemic status, occurrence time and source references. Subject accounts are mapped to a person when recorded. Verified merges are resolved when reading, while an unlinked account cannot inherit the former person's history. Ordinary revisions cannot change subjects or sharing classes, or discard prior source restrictions.

`project(conversation, people, cutoff, now, configuration)` reads the latest revision of each item at the captured watermark. Source-scoped free text is returned only when **all** its sources are visible to the requesting conversation under existing event permissions. Owner-private access does not extend to owner messages in groups. Debug namespaces remain isolated. Callers select relevant person IDs; they must capture the watermark before asynchronous preparation and freeze the resulting projection for retries.

Cross-scene mood and attitude are restricted to finite labels. Their projections omit sources, cause text and platform accounts. Mood expires after two hours by default. Topics and episodes use a 72-hour horizon; relationship notes use 30 days. Current facts and unresolved commitments do not expire. Cancellation and withdrawal revisions remain available to prevent old snapshots from presenting an item as active.

Projection budgets use UTF-8 bytes and retain complete items. Corrections and inactive revisions precede commitments, relationships and other material. Omitted records are counted rather than silently truncated. The caller must use that count to indicate incomplete material or retrieve further evidence. Nothing is deleted by age or budget.

## Remaining integration

The implementation plan still requires counted two-minute extraction and conflict reprocessing; conservative reply-tail integration; per-conversation snapshots and append-only `memory_delta` entries; permission-epoch fencing; legacy person-summary migration; common persona-core editing; settings and dashboard management; and provider-backed consistency/cache evaluation. Storage tests alone do not establish those behaviors.

Schema 31 adds empty tables without backfilling or rewriting messages, requests, accounting, person summaries or Session generations. Normal history clearing retains shared continuity evidence. Owned debug cleanup removes its continuity records, revisions and idempotency batches alongside its other memory.
