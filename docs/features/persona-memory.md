# Persona and Chat summary coordination

[中文](persona-memory.zh.md) · [Context](chat-context.md) · [Cost record](persona-summary-results.md)

Schema 35 adds [reply-driven scheduling](chat-participation.md). Acknowledged delivery starts short-summary pressure, with at most 128 records ending at the reply and only newly covered evidence written. Cold admission defaults to one hour or the original guidance position leaving the planned window. Admitted Chat obtains its guide before freezing. Passive sessions accumulate refresh demand locally.

The optional third route is maintained on `codex/continuity-persona-agent-eval` and defaults to disabled. Chat settings control activation. Node 24, SQLite, the native dispatcher and counted inference own execution.

## Inputs and evidence

Pressure summaries reuse the complete frozen Chat prefix, including messages and images. Only the suffix asks for the newly covered range, with factual and subjective fields targeting about 100 Chinese characters each. This is a soft prompt target. Local evidence annotations must quote the corresponding summary and actual newly received or confirmed-delivered messages. Drafts, injected guidance and restored quotes do not become new experiences.

The persona compiler admits natural-language summaries only. One source segment occupies one slot and carries both directions in one user message. Its stable short ID, tier and original occurrence interval precede the text. Small candidate numbers resolve locally. System messages contain administrator character text and task protocols. Receipts, media, source arrays, complete submissions, decision JSON and the global fact table stay in local evidence. Authorized corrections are rendered as short natural-language updates.

Each short ID resolves to its namespace, conversations, exact messages, source revisions and parents. Lookup rechecks access and conversation epochs. Owner-private reads the formal library, ordinary private reads verified same-person private sources, group/social reads its own conversation, and debugging has a separate namespace. Legacy unattributed descriptions remain owner-only. Restricted readers of mixed-source consolidation receive safe authorized child-summary excerpts; private causes do not travel with shared finite labels.

Existing event, person and Chat analysis continues. New revisions enter a transactional outbox; only their natural-language fields reach the persona. Administrator presets maintain the character core.

## Window and scheduling

Defaults are 16 messages/180 seconds for short summaries and 32/300 for guidance demand. The first acknowledged reply counts as one. Subsequent real inbound and confirmed outbound messages increase pressure, with deadlines bounded by the original acknowledgement time. Inbound traffic advances pressure and replies advance evidence endpoints. Completion waits for another acknowledgement. Admitted Chat schedules guidance updates. Failure retains requests, responses and separate skipped coverage. Later independent admissions have a new identity. Unknown outcomes stop automatic retries.

Upstream summaries and downstream guidance retain independent progress. A first guidance request may contain a long seed and an empty window. Later summaries append when they arrive. No work means no empty inference. Frozen requests retain their evidence boundary, access, selection and settings; restart reuses known received responses.

More than 128 nonempty source segments triggers consolidation of the evicted portion, retaining the latest 64. Pending submissions remain separate. The persona keeps one long block and at most four middle blocks, with whole visible-body allowances of 1024 and 512 tokens. On the fifth middle block, the existing long and four prior middle blocks consolidate first. Stage results persist before an atomic generation change. Bounded recursive groups handle oversized consolidation; known successful stages reuse their exact input identity.

Requests append in the order fixed prefix, long memory, middle memory and source window. Late arrivals preserve their original timestamps. Persona integration, guidance and consolidation enforce 32768 input tokens and 128KiB of final request JSON before paid dispatch. Admission first reduces batches or consolidates bounded groups. An oversized single block stops with an inspectable reason. Chat pressure summaries retain their complete Chat prefix.

The offline DeepSeek-V4.1-Flash-1017 vocabulary is pinned and hash-checked. Input estimates include a margin for role and reasoning headers; other models use a conservative UTF-8 byte bound. Diagnostics distinguish preflight estimates and request bytes from provider usage. Cache savings are measured through actual usage.

## Installation and verification

Schema34 adds blocks, cutover boundaries, preflight sizes and bounded-validation accounting. Existing Sessions and full inference evidence remain retained. A legacy persona requires explicit administrator cutover into one long seed of at most1024 tokens. Seed, watermarks and an empty window commit atomically. Only subsequent submissions enter the new layout; boot never launches a paid historical backfill.

`scripts/evaluate-persona-summaries.ts --live --config <private-config> --conversation <owner-private-ID>` verifies one seed-only guidance request against a stopped installation with an exclusive database lease and the native dispatcher, runner, accounting and route. It starts no adapters. A fixed ignored task ledger admits at most three calls and USD0.05 reserved at Flash all-miss peak prices. An already-started run cannot implicitly repeat. Historical evaluation scripts are sealed. Seeds and raw validation evidence stay private.

Behavior checks cover both asynchronous startup orders, 129-source rollover, fifth-middle consolidation, evidence resolution, authorized views, corrections, cancellation, recovery, input admission and durable budgets. Delivery also checks both type targets, keyless replay, prompt/document checks, install smoke and both CI platforms. Initial summary-layout activation used disabled QQ and NapCat; later upgrades preserve the administrator's current adapter switches. [Reply-driven memory](chat-participation.md) describes schema35 receipt admission and keyless verification.


Schema 36 supersedes the single-attempt failure policy with [classified bounded retries](inference-retries.md) for short summaries, integration, guidance and consolidation. Queue retirement waits for final failure; unknown outcomes still stop immediately. Format validation runs before a response becomes a reusable successful result.
