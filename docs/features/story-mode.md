# Story mode

[中文](story-mode.zh.md) · [Plugins](plugins.md) · [Chat context](chat-context.md)

Enable Story mode with its card switch in the plugin list, then open configuration to enable the intended scenes and select their conversation IDs. Configuration has no separate activation switch. Anyone in an allowed conversation can send `/故事模式` to enter or `/结束故事模式` to finish. The mode belongs to the whole conversation. Commands and fixed notices are retained in history but never sent to a model.

The plugin card menu opens full-page configuration and a separate Story sessions page. Session records are not shown on the plugin list.

## During a story

Story mode freezes the static layer, committed memory and pre-story window. Historical mood and persona guidance stay in place, while the ordinary active tail is omitted. A dedicated instruction follows the pre-story history, then participant input and confirmed Miku replies are appended:

```text
Normal: static → memory → A → B → C → active
Entry: static → memory → A → B → C → story instruction
Story: static → memory → A → B → C → story instruction → D → E → F
Diary: static → memory → A → B → C → story instruction → D → E → F → diary task
Normal again: static → memory → A → B → C → story diary → X → active
```

New participant input bypasses Laya and sleep admission, uses the configured coalescing delay and receives an ordinary serialized text reply. Adapter authorization remains required. Model requests contain no executable tools, and controller validation rejects tool invocation. Existing static tool descriptions remain intact; a cold entry also uses the ordinary static builder. Story replies neither request nor output mood deltas, create mood captures/candidates/settlements, or inject new mood snapshots. No memory action, ordinary summary or persona guidance is generated for this conversation. Other conversations retain normal behavior.

Every story reply also carries the short `story-explicit` policy from Functional prompts → Story mode: the shared fiction accepts direct explicit content in Miku's voice instead of refusing, euphemising or skipping it. It follows the story instruction in the same frozen binding, stays out of the closing diary request and never appears in ordinary chat, which keeps its own preset text. Administrators can edit this policy together with the story and diary policies in Chat settings → Functional prompts; program-enforced restrictions remain authoritative.

The retained window does not slide, rebuild on settings changes or trim when normal message thresholds are crossed. New settings apply after finishing. The story and diary policies are editable in Chat settings → Functional prompts; program-enforced restrictions remain authoritative. Proactive timers, plans and greetings do not interrupt the story. Opportunities that become due during it expire without a later catch-up.

Only new, meaningful participant input refreshes the ten-minute idle clock. Replies, duplicate delivery and system notices do not refresh it. QQ records activity before asynchronous media work. A pending earlier QQ receipt settles before the final diary is frozen. Incoming messages after the deadline wait for closing and belong to normal chat.

## Finishing and failure

An end command, ten minutes without participant input, a context/request hard limit, disabling the plugin or removing the conversation permission starts closing. New dispatches stop at the boundary; in-flight requests and sends settle without uncertain replay. Closing freezes the complete pre-story context, instruction, story inputs and confirmed Miku replies, then appends the diary task. Message identities explicitly restrict its subject to D, E and F. The static layer, committed memory and A, B and C provide background only. The existing `recentSummary` model writes a short first-person diary using the recent-summary token target. It recalls Miku’s subjective impressions and feelings and distinguishes fictional events from reality. The diary is not delivered to participants.

The new diary task returns internal JSON `{diary,emotionDelta}` in the same summary request. Only this closing task may output one five-dimensional mood delta, reflecting Miku’s experience of creating the story rather than a fictional character’s emotions. One transaction installs the diary, completes the mode and accumulates the delta against the latest shared mood, deduplicated by story ID. Omitted or empty deltas mean no change. Invalid deltas follow ordinary Chat rules: retain the valid diary and skip mood settlement without a separate retry or mood-analysis request. Numeric metadata does not enter the diary prose.

The existing [classified retry policy](inference-retries.md) applies: at most three retries, including at most one output correction with bounded feedback. Model choice and input remain frozen through retries. When closing succeeds, one transaction installs the diary and completes the session:

`static → memory → A → B → C → Miku’s story diary → next normal message → active`

The diary is one ordinary window message and rolls out with the window; it is not pinned in committed memory. Raw story messages, commands and fixed notices do not advance ordinary window or mood-snapshot counts. The diary contributes one message. Closing does not force a mood snapshot: the existing 32-message interval still determines its next injection.

After exhausted or non-retryable diary failure, the replacement is **“刚才进行了一段故事模式对话，但本次总结生成失败。”** It also counts as one message and leaves mood unchanged; normal chat then resumes. Oversized input is not silently cut down for either Chat or the diary. If the full diary request cannot fit, the same failure replacement is used. Unknown requests are not automatically resent.

The diary can participate in subsequent normal memory processing, with an explicit fictional-experience marker. Raw story messages are excluded from window rebuilds, restored quotes and subsequent extraction. Original messages, attachments, provider requests/responses and accounting remain in their original stores. Context replacement is not history deletion or a delivered message. Its virtual identity remains available for memory provenance.

## Persistence

Schema 38 adds command receipts, story sessions, source visibility, context replacements and saved request framing. New story and diary bindings use internal protocol version 2 with the existing tables. Frozen tasks without a version retain their original format, including plain-text diaries, without adding mood settlement or rewriting dispatched requests. One conversation can have one entering, active or closing story. Source membership is explicit rather than inferred from a contiguous global sequence range. Story projections, frozen model work, retries and activity survive restart. Shutdown retains progress; clearing or deleting a conversation removes only its owned story content and prevents late installation. Historical Session generations are unchanged. Synthetic tests and a clean install smoke verify local behavior; they do not establish real-provider or QQ production acceptance.
