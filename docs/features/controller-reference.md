# Controller reference

[中文](controller-reference.zh.md)

## Runtime ownership

The controller owns the in-process agent, private model routes, request accounting, controlled tools and durable delivery. `application.agent` selects build fingerprint, execution timeout, event bound, context limit and output limit. Chat and background inference have separate serialized lanes. Detailed tool access and continuation rules belong to [tools](tools.md).

## Database and observations

The current database version is owned by `SCHEMA_VERSION` in [store.ts](../../src/store.ts). Opening an older supported database applies monotonic migrations. Normal messages, attachments, calls, usage and memory remain permanent. Historical execution fields and original Session files are readable evidence, not executable configuration. See [migration](../migrations/v1.0.0.md).

`application.databaseBusyTimeoutMs` defaults to 5000 and accepts 0–60000. Lock expiry fails the operation without replay. Lists and accounting use indexed metadata; complete private request/response bodies load only on demand. Unknown model, tool and delivery outcomes stay stopped and visible. [Adapter deletion](adapters.md) preserves ownership isolation and content-free accounting.

## Validation ownership

Controller tests cover budgets, complete batches, cancellation, recovery, memory and delivery. Recorded provider events verify the independent runner without a model key. Real provider, installation and user-triggered QQ checks are separate evidence. The application never enables retired self-evolution, approvals or publication from historical records.
