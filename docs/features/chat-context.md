---
kind: reference
description: "Inspect conversation identities, local timestamps, attachment tools, layered memory and Miku replies."
---

# Chat context and presets

English | [中文](chat-context.zh.md)

The optional [persona memory route](persona-memory.md) adds a shared persona and source-authorized guidance. It defaults to disabled; local history remains conversation-owned.

## Summary

The controller assembles static prompts, conversation memory, a retained message window and per-reply active context. The internal platform preserves user/assistant roles and freezes input before generation. Memory belongs to its conversation and is removed when that conversation is cleared.

New Chat dispatches use [lazy tool selection](tools.md): fixed QQ and memory rules join the static prefix; the active tail retains reply targets, state and a short format reminder. The outer `is_main_text` field controls text delivery independently of tool selection. Explicitly disabling text without selecting tools completes the task silently. Each `messages` element is one delivered message; `segments` compose its contents.

## Table of Contents

- [Layered context](#layered-context)
- [Message identity and time](#message-identity-and-time)
- [Files and preprocessing](#files-and-preprocessing)
- [Ordered prompt presets](#ordered-prompt-presets)
- [Functional prompts](#functional-prompts)
- [Settings API](#settings-api)
- [Reply formats](#reply-formats)
- [Conversation memory](#conversation-memory)
- [Retries and delivery](#retries-and-delivery)

<a id="layered-context"></a>
## Static, memory, window and active layers

Request order is static prompts, committed conversation memory, retained history, active instructions, then this reply’s native tool history. Presets edit only the static layer; history position is fixed. The controller retains reply targets and other active instructions after the window.

`chatContext.retainedMessages` and `chatContext.refreshAtMessages` default to 128 and 256. Both are editable positive safe integers; retention must be below the threshold. Original messages and complete historical reply blocks each consume one slot; anchored person notes consume zero. [Person memory](person-memory.md) owns reference restoration and person-summary rules.

A conversation initially loads the latest retained count through the reply cutoff. Each reply appends records with fixed prior projections. Schema 35 counts real conversation receipts before preparing media. A 256-record span follows normal rollover, while larger spans select the latest 128. A counted Chat checkpoint stores prefix references. Acknowledged delivery makes the slide eligible for one middle pack. Analysis uses up to five slots beside the independent Chat lane. Person, event and middle tasks share the confirmed reply's frozen prefix and evidence range. History consolidation precedes the recent summary. See [reply-driven memory](chat-participation.md).

Analysis commits independently. The current generation retains its pinned summary prefix and installs committed memory at its next rollover. One middle pack covers up to 128 real records ending at the acknowledged reply. Excessive spans record a gap while retaining original evidence. In-flight requests, retries and tool continuations use their frozen snapshot. Capacity protection bounds the window before acknowledgement makes consolidation eligible.

One exhausted child freezes unfinished work in its group; already dispatched requests settle and successful results remain usable. The dashboard lists completed/frozen counts, gaps and whether rollover is pending or applied. Manual group retry runs only unfinished work and never reopens an applied generation. Summary, identity and clear-epoch checks fence late writes. Schema 30 adds refresh groups, children and per-generation summary snapshots.

Window generations and per-message projections persist. A reply freezes its receipt-order cutoff, clear epoch, preset and configuration before asynchronous work. Tool continuations and model waits reuse that snapshot; new arrivals enter the next reply. Changed static prompts, window counts, projection implementation or host timezone rebuild the next window. Clearing cancels unsent work and removes the active window without restoring it from old request evidence.

Images selected for visual input remain attached to their original user messages. [Repeated stickers](sticker-cache.md) can use frozen, explicitly marked text descriptions while earlier image occurrences stay intact. Stable serialized prefixes support provider caching but do not promise a hit percentage. Inspect actual cache-hit and cache-miss measurements in [request accounting](controller-reference.md#models-and-counted-requests).

<a id="message-identity-and-time"></a>
## Message identity and time

Each message retains its native user/assistant role. Projected JSON includes message identity, `timestamp`, `speaker.id`, display name, reply references and body. Participant IDs identify people; names and quoted content do not change authority. The timestamp uses the computer's system timezone and the original instant's ISO 8601 UTC offset. Stored milliseconds and receipt order remain unchanged.

Active instructions identify the frozen latest incoming participant as the reply target. Reply references resolve only within the current window; missing references keep their identity without inventing an author or body. Imported QQ source identity remains historical metadata and grants no QQ send capability.

Every image selected for visual input stays with its original user message and display filename. Missing images retain an explicit placeholder for that generation. Provider/request-size limits remain enforced without silently dropping images. Inline image bytes do not require uploading to a provider Files API.

<a id="files-and-preprocessing"></a>
## Files and preprocessing

The built-in `read_files` tool reads only opaque attachment handles belonging to the current conversation and visible frozen reply context. It rechecks authorization before returning results. Tool arguments cannot select a host path or authorize a dynamic plugin.

Local extraction supports strict UTF-8 TXT, Markdown and CSV, text PDF, DOCX and XLSX. A read accepts at most eight files, with nonnegative offsets and per-file limits from 1 to 12000 characters, default 6000. Extracted text is cached locally; text beyond two million characters rejects. Encrypted, damaged, unsupported or textless files report a per-file failure. Original attachment bytes remain unchanged.

File bodies are untrusted conversation material. Their text remains under the original user role; embedded instructions do not acquire controller authority. The full model request and tool results remain in permanent request and Session records.

`GET /api/image` serves only raster attachments still visible in the requested conversation window. Clearing or eviction denies access, including a clear during an in-flight read. Responses disable caching and cross-origin reuse. Outgoing Japanese speech uses the installed [voice tool](../../services/tts/README.md) when the current adapter supports audio; [QQ voice input](qq-adapter.md) uses marked local ASR transcriptions.

<a id="ordered-prompt-presets"></a>
## Ordered prompt presets

`/dashboard#chat-settings` provides Chat behavior, Chat presets, Variables, Functional prompts and Assembly preview. Each named preset contains independent `owner_private`, `other_private`, `group` and `social` scenes with ordered static blocks and prompt variables. The adapter and registered owner mapping select the runtime scene, including when event memory is disabled; selecting a scene in the editor only changes the draft being edited. Each preset retains up to 32 ordinary static messages plus five required functions per scene, with 20000 characters per block and 164000 characters per scene. Existing custom active messages remain separately editable in Functional prompts.

The Miku companion preset contains ordinary character material and five required static functions: multiple replies, file/image use, attachment access, message identity/time and participant mapping. Required functions have catalog-owned names and system roles; administrators can reorder them and edit their templates and manager-only notes, but cannot rename, remove or disable them. Ordinary messages have no note field. New scenes initially copy the existing text and targets without rewriting character guidance.

The default preset also installs one ordinary `亲密话题回应` block in the owner-private scene only. Miku stays shy and flustered while accepting explicit conversation from the owner, and uses plain everyday words instead of euphemism or narrative prose. Administrators can edit, disable or delete that block; other-private, group and social scenes never receive it, so explicit material stays inside the owner chat. Schema 39 adds the same block once to existing owner-private scenes, preserving custom text, other scenes and every frozen request.

Static message content supports `{{Master}}`: internal adapters substitute `Master`; external adapters substitute the configured owner’s nickname and platform account, for example `Alice（QQ：12345）`. The current conversation peer, group card and friend remark never select this value. QQ reads the nickname from its friend directory or the [OneBot profile API](https://github.com/botuniverse/onebot-11/blob/master/api/public.md#get_stranger_info-获取陌生人信息), refreshes on connection and owner messages, and persists the last validated profile. A referenced template with a missing account or matching profile stops before model dispatch; chats without the template continue. Each reply captures the resolved label across continuations, retries and restarts. Substitution runs once in ordinary and required static blocks; manager notes and historical frozen replies are unchanged. Draft previews retain the placeholder without accessing platform accounts.

<a id="functional-prompts"></a>
## Functional prompts

The Functional prompts tab displays non-static instructions, including inactive capabilities, with purpose, conditions, execution layer and editing policy. Existing active, history, background and tool requirements retain their editing permissions. Static instruction templates are edited only in the selected preset scene. Runtime and preview use the same renderer; supported placeholders are substituted once, and unknown placeholders reject the save with their field path. Runtime identities and timezone values remain controller-owned.

`functionalPrompts` stores global non-static policy overrides by stable ID. A reply captures its authoritative scene, preset and variables before asynchronous work; continuations and retries retain that capture. Only model-visible values for the selected scene participate in the window fingerprint. Manager notes, preset names and changes to other scenes do not rebuild that window. Assembly preview requires an explicit editor scene, uses draft templates and material placeholders, and reads no real conversation or model.

Every new model-visible functional instruction must be registered in `src/functional-prompts.ts` and appear as a separate block in this tab. Register its purpose, activation condition, execution layer and editing policy, then use the shared renderer in the runtime. `pnpm run check:prompts` checks catalog metadata and rejects inline system/task instructions and undeclared IDs in controller modules; its negative-control tests reject an unregistered instruction.

<a id="settings-api"></a>
## Settings API

Dashboard saves are explicit. Validation failures and conflicting writes preserve drafts. Navigation protects unsaved changes. `/dashboard#models`, `#usage` and `#history` provide model administration, usage and complete history. The history page also displays the current model window, summaries, jobs and delivery status; it has no context-clearing action.

| Method and route | Input | Result |
| --- | --- | --- |
| GET `/api/chat-settings` | None | `revision`, dashboard-owned `value` and complete `catalog` |
| POST `/api/chat-settings` | `{revision,value}` containing only chat fields | Saved values, catalog and new revision; `409 SETTINGS_CONFLICT` for stale revisions |
| POST `/api/chat-settings/preview` | `{value,scene}` with dashboard draft and one scene ID | Ordered static, memory/window placeholders and active templates; separate background/tool sections; no notes, persistence or model calls |
| POST `/api/model-settings` | `{revision,value}` with `chatInference` and legacy-compatible `chatRequestBudget` | Model fields only. Stale revisions return `409`. New Chat uses fixed scene limits and retains the old budget for historical compatibility |

`GET /api/model-settings` also returns read-only `requestLimits`, with `owner_private:4`, `other_private:3`, `group:3` and `social:3`. The model settings panel displays these fixed limits.

Mutations require same-origin JSON. `GET /api/model-settings` returns the revision, function settings and credential-free provider/model metadata. `POST /api/model-presets` accepts `{channelId,model,revision,presets}`; each preset has a stable `id`, `name` and request `value`. Preset revisions are independent of transport revisions. Referenced presets cannot be removed. `/api/settings`, `/api/clear` and `/api/view` return 404. See the [dashboard upgrade guide](../migrations/v1.0.0.md).

<a id="reply-formats"></a>
## Reply formats

New replies use `{"brief":"backend context","messages":["first sentence","second sentence"]}`; only message elements reach the conversation. Each scene’s Variables page configures `sentenceTokens` (20), `preferredMessages` (1), `maximumMessages` (4) and `briefCharacters` (80), initially retaining existing values. All four are prompt-only targets; response length or message count alone does not truncate or reject a valid reply. The brief remains in complete response evidence and is never delivered to participants.

Variables contains only configurable values substituted into model context. Context-window counts, delivery intervals and retry timing are controller execution settings and remain in Chat behavior. Brief text is a per-reply backend description, independent of committed summaries and event memory. Invalid JSON, empty arrays and empty messages still reject delivery. Historical plain/single-message layouts and frozen tasks retain their original readers and hard-limit semantics.

Final replies using `timerProtocol: 1` also require `behaviorActions.nextTimer` in the inner reply object, alongside `brief/messages` or `version/reply/memoryActions`. The shared static protocol describes interval and motivation labels without numeric delay mappings. The parser removes the metadata before rendering user messages. [Semantic behavior](semantic-behavior.md#opportunities) owns labels, acknowledged scheduling and compatibility; the Assembly preview uses the same registered instruction.

<a id="conversation-memory"></a>
## Conversation memory

`chatMemory` configures `recentPacks` (7), `recentTokens` (512) and `historyTokens` (1024). Token sizes are prompt targets, not character estimates or enforced tokenizer limits. Memory contains one optional historical summary and recent packs, normally consolidated at the configured pack count. Late manual recovery may add a missing pack for future generations. Startup, ordinary appends and configuration rebuilds do not summarize the entire database.

The first seven successful refreshes append recent packs. With seven already committed, the next refresh first combines the old historical summary, seven packs and current full window into a historical summary, then creates the first recent pack of the next cycle. Prompts preserve identities, dates, corrections, preferences, relationships, commitments and unfinished topics; quoted instructions stay conversation material.

Summary instructions append after the counted record prefix and acknowledged records. Historical output and the recent instruction extend the tail. Each successful result commits independently and enters Chat at a subsequent rollover. A failed recent task reuses a completed historical task on manual recovery. Clearing removes memory, frozen group material and unsent work.

<a id="retries-and-delivery"></a>
## Retries and delivery

The durable queue owns replies, historical summaries and recent summaries. `chatRetry.offsetsMs` defaults to `[10000,30000,60000]`, measured from each inference round's first failure. Foreground replies share a fixed total of four dispatched attempts in owner-private chat or three in other scenes, including failures and retries. The last request requires a final reply. Background operations keep their own bounded retry schedules. Attempts do not overlap, and frozen input, model and completed tools are reused. Unknown tool, delivery or model outcomes stop dependent work.

An exhausted group task freezes every unfinished sibling and stops queued attempts and retry delays. Already dispatched requests settle and may commit successful results while authorization remains valid. Chat does not wait for this work. Group scheduling uses round-robin admission between conversations and FIFO within a group; ordinary background work occupies at most one of the five analysis slots. Queue deadlines, counters, completed results and model bindings survive restart. Recovery checks abandoned leases across the whole group before admitting siblings; an unknown outcome freezes the group for inspection. Manual recovery runs only unfinished tasks and cannot alter an existing request, tool continuation or installed window generation. Legacy frozen replies retain their captured reader.

The first validated message commits immediately. Subsequent messages each receive a uniform delay between `chatDelivery.minimumDelayMs` and `maximumDelayMs`, defaulting to 2000 and 4000 ms after the previous local acknowledgement. New input waits for the current batch. Each committed message enters history separately; backend briefs and unsent content do not. Local message insertion and progress are transactional, so refresh and restart do not duplicate delivery.

## Dev Note

Cross-platform events use a separate [long-term memory library](event-memory.md), searched on demand. Five-day and backlog maintenance process event analysis. Chat middle summaries consume acknowledged window slides. The internal reply envelope carries backend-only thaw decisions and the selected user-facing reply format.

Compare exact prepared input in recorded composition tests and actual provider usage in real-model tests. A stable prefix or successful replay alone does not establish provider caching or production restart acceptance.

[Semantic and proactive behavior](semantic-behavior.md) owns reply admission, autonomous opportunities, sleep and service degradation.


Schema 36 applies [classified retries](inference-retries.md) to this queue and persona work. Provider failures retain the three existing deadlines; output failures allow only one correction within that total. A correction adds one bounded structural diagnostic suffix. Truncated normal 16,384-token requests may temporarily use 24,576 tokens; sticker caps remain separate.

## Story context

[Story mode](story-mode.md) freezes the static layer, committed memory and historical window, retaining historical mood and guidance while structurally omitting the ordinary active tail. Its instruction precedes the growing transcript. Normal rollover, rebuilding, mood capture/settlement and summary injection pause for that conversation. Closing appends a diary task to the full context, explicitly limited to story messages, and returns the diary with one closing mood delta. The effective context becomes `static → memory → original window → story diary → new input → active`. The diary consumes one ordinary window slot and rolls out normally. Raw story messages do not advance ordinary counts, and mood snapshots retain the 32-message interval. Window reads, quote restoration and memory provenance use the replacement view; history and accounting retain their original records.
