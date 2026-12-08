# Five-dimensional emotion

[中文](chat-emotion.zh.md) · [Chat context](chat-context.md)

Formal conversations share Miku's mood. Each debug conversation has an isolated namespace. All five dimensions start at 0.00, with zero representing neutral. Current values range from −5.00 to +5.00 and use integer hundredths. Idle periods retain the last confirmed values.

| Dimension key | Positive tendency | Negative tendency |
| --- | --- | --- |
| 开心 | Joy, happiness | Low spirits |
| 伤心 | Loss, sadness | Relief, lightness |
| 生气 | Calmness, tolerance | Irritation, anger |
| 不安 | Security, confidence | Tension, anxiety |
| 兴趣 | Curiosity, anticipation | Boredom, disinterest |

## Model protocol

New foreground turns capture `emotionProtocol: 1`. Final text may include `emotionDelta` at the outermost `is_main_text/reply` envelope, for example `{"is_main_text":true,"emotionDelta":{"生气":-0.30,"兴趣":0.15},"reply":{"brief":"Brief","messages":["Body"]}}`. QQ and event-memory replies use their respective inner formats. Explicit silence may return `{"is_main_text":false,"emotionDelta":{"开心":-0.10}}`. Terminal `send_voice` accepts the same field in its tool arguments.

Only changed dimensions are necessary. Omission or `{}` means zero change. Each delta ranges from −10.00 to +10.00 with at most two effective decimal places. Accumulated values clamp at the endpoints. Unknown keys, incorrect types, precision or range discard the entire delta batch while valid text, voice or silence completes normally. Local audit records the rejection and full response evidence retains the original field.

Intermediate text, tool selection and background analysis skip settlement. Final text settles after every bubble is acknowledged, voice after its terminal acknowledgement, and explicit silence in its local completion transaction. Candidates bind to final delivery identities; text fallback after failed voice supplies a replacement candidate. Failed, cancelled, cleared and unknown outcomes skip commit. Durable dispatch identities deduplicate settlement across restart and repeated acknowledgements. Transactions add to the latest shared values so independently staged conversations accumulate correctly.

Story performance neither requests nor outputs mood deltas and creates no captures, candidates, settlements or new snapshots. The only exception is the versioned [story closing diary](story-mode.md): the same `recentSummary` request returns `{diary,emotionDelta}` and settles once by story ID in the transaction that installs the diary and completes the story. Diary failure leaves mood unchanged. Invalid deltas retain the diary and skip the change; legacy plain-text diary tasks add no settlement. Numeric metadata stays outside the diary prose.

## Window snapshots

Each conversation receives a full snapshot before its first reply. At least 32 additional real incoming or confirmed outgoing records in that conversation make another snapshot eligible before the next reply. A backlog of 100 produces one snapshot and resets counting at that input cutoff. Elapsed time, other conversations, system notices, restored quotes, tool continuations and snapshots are excluded from this count.

A new snapshot is a system message at the end of the window layer, before active instructions, containing only the five current values. Earlier snapshots follow window retention; trimming or configuration rebuild carries at least the latest one. Tool continuations and retries reuse the turn's frozen snapshot and position. The first actual Chat request checkpoint advances the injection cursor in the same transaction. Previews and passive traffic only read state.

During a story, existing snapshots remain but no new snapshot is injected. Closing neither resets the interval nor forces an injection. Raw story messages, commands and notices contribute no messages; the replacement diary or failure note contributes one toward the ordinary 32-message interval.

## Persistence and inspection

State, per-conversation injection cursors, frozen candidates and settlement markers use existing SQLite `meta` and `conversation_meta` storage, with validation on reads. Clearing a formal conversation resets its injection cursor. Debug cleanup removes owned isolated state. Foreground terminal settlement and the versioned story closing diary own numerical updates.

The functional-prompt catalog exposes fixed mood rules and the snapshot template. Layer monitoring and assembly previews show their placement and conditions. Conversation inspection shows snapshots in window order. Main and the persona branch share this protocol and metadata format while retaining their respective database versions. Frozen historical turns use their captured protocol.

Upgrade through normal admission shutdown and settlement, preserve matching application/database backups, and inspect history, requests, accounting and Sessions on a private copy before activation. After activation, natural Chat requests and acknowledgements verify real snapshot injection and settlement.
