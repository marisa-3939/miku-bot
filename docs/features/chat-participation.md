# Memory driven by confirmed replies

[中文](chat-participation.zh.md) · [Chat context](chat-context.md) · [Persona](persona-memory.md)

The controller binds each acknowledged Miku reply to its counted Chat request. Delivered text, voice, images and faces activate short-summary work. Receipt and outbound message commit together. Receipt identity deduplicates repeated acknowledgements. Generation failures, unknown sends, explicit silence and standalone pokes do not activate a summary timer.

## Short summaries

The first acknowledgement counts as one message and starts the 16-message/180-second pressure timer. Further real inbound and acknowledged outbound messages increase pressure. Deadlines can only move earlier. Inbound traffic advances pressure. Acknowledged replies advance the evidence endpoint. Completion waits for another reply to activate the next batch. Replies arriving during a frozen batch belong to subsequent work.

The evidence window contains at most 128 real conversation messages ending at the latest captured acknowledgement. Previously covered records supply context. Only newly covered facts and feelings enter this summary, targeting about 100 Chinese characters per direction. Successful and skipped coverage remain separate. Sequence gaps caused by other conversations never count as pressure.

Static protocols, pinned memory, guidance, original records, quotes and images come from the counted Chat request, verified by a prefix boundary and digest. Real records arriving between its cutoff and acknowledgement append through the same media projector. A final summary instruction specifies the exact allowed evidence. An unverifiable prefix records a skipped boundary and waits for a new verifiable reply. The complete shared prefix may exceed the 128-record evidence window.

## Chat windows and middle memory

The existing `chatContext.retainedMessages` and `refreshAtMessages` settings default to 128/256. Preparation counts real records within the conversation before projecting media. A 256-record span follows normal threshold rollover. Spans of 257 or more jump directly to the latest 128. Threshold, guidance-journal and capacity rollovers become eligible for one middle pack after acknowledged delivery.

The middle pack covers 128 real records ending at the acknowledged reply, with coverage and rollover identity separate from short summaries. Skipped older spans retain evidence and an explicit gap. Bubble batches, duplicate receipts and restarts share the same rollover identity. Five-day maintenance, backlog and administrative event catch-up schedule their event/person work. Chat middle summaries consume acknowledged rollovers.

Recent summaries and historical consolidation require the confirmed reply at the exact frozen cutoff. Creation, dispatch, manual retry and commit all check the same conversation, context epoch and sliding generation. Inbound traffic, explicit silence, failed generation, failed or unknown sends and standalone pokes create no new middle pack. Work authorized by an earlier receipt can finish during silence. A later acknowledged slide can summarize earlier inbound context within its bounded window.

Unfinished legacy summaries without this receipt stop with `PARTICIPATION_REQUIRED`. Prior summaries and counted requests, responses and usage remain available. Old Chat turns can still restore their frozen snapshots. A new summary, its persona submission and task completion commit together.

## Guidance admission

With persona enabled, admitted Chat checks guidance before freezing its input. First use, `personaMemory.coldGuidanceMs` of guidance or conversation age (default 3600000 ms), the original guidance position leaving the planned window, or invalid sources/permissions require a new guide first.

Repeated appearances of the same version preserve its original position and first injection time. Warm conversations reuse valid guidance. The 32-message/300-second pressure timer marks refresh demand and an admitted reply schedules required updates. Passive traffic and changes in other conversations update local state.

Cold order is `guidance → guided Chat → acknowledgement → pressure summary`. Guidance may read a long seed before new upstream summaries arrive. A reply shares its in-flight guidance. Failure or unknown outcomes retain evidence and stop that reply's Chat dispatch. A later independent admission has a new identity. Tool rounds and safe recovery retain the reply's frozen guidance version.

## Durability and validation

Schema 35 adds counted-request references, acknowledgements, skipped coverage and original guidance positions. The migration boundary preserves historical evidence, retires undispatched automatic work and retains settlement evidence for dispatched requests. Prior requests, messages, Session generations and accounting remain available.

Settings expose the cold interval. Diagnostics show waiting receipts, pressure deadlines, reply anchors, recent rollover ranges and guidance refresh reasons. Keyless tests use native Chat, delivery and maintenance entrypoints to check prefixes, images, overlapping evidence, 256/257/300 boundaries, failed/duplicate receipts and recovery. `scripts/replay-chat-participation.ts` opens the source database read-only, retains receipt timing with placeholder text in an in-memory store, and uses inference callbacks that refuse network dispatch.

The fixed sample from 21:54 to 22:53 Japan time on 2026-11-05 contains 19 short-summary calls. Eighteen came from passive traffic in two groups, accounting for 417,773 input tokens (18,304 cached and 399,469 uncached). Replaying their 221 unique receipts dispatches zero short-summary, middle-memory or guidance calls. The stored private-chat sample shares 151 identical prefix messages, including one image, between actual Chat and short-summary requests. Historical timing and existing requests supply this comparison, with zero new paid model calls.

A pinned read-only production snapshot was rehearsed privately through schema 34→35. Row hashes across 80 retained historical tables match; 9,179 existing messages and 1,808 model requests remain unchanged. The new receipt table is empty, with no historical spectator backfill. No adapter or inference client runs during rehearsal; full hashes and source evidence remain private.
