---
kind: reference
description: "Manage installed Chat tools and implement conversation-scoped plugins with lazy parameter loading."
---

# Chat tools

English | [中文](tools.zh.md)

## Summary

Dashboard → Tools lists installed tools. Enable or stop each tool, search its name or description, and open its configuration. Stopping prevents new invocations while already started work completes. Failed lifecycle operations remain visible on the card.

## Table of Contents

- [Model requests](#model-requests)
- [Management](#management)
- [Developing a tool](#developing-a-tool)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="model-requests"></a>
## Model requests

The static prompt contains tool names and their existing one-sentence summaries. The first request omits native definitions. `is_main_text` and `tools` independently control text and tool selection. `{"is_main_text":false}` ends silently, while adding `tools:["read_files"]` requests detailed usage. True requires a nonempty `reply` in the existing reply format and may also include `tools`. A response without tools completes the task with a reply or explicit silence. JSON key order does not affect validation.

After selection, the second request receives the selected tools' detailed instructions and parameter schemas. Native `tool_calls` may coexist with a text JSON envelope in `content`, such as `{"is_main_text":true,"reply":existingReply}`. Tool calls belong in the provider's native message field, never inside the content JSON; a misplaced call receives a targeted correction before any effects. Empty native content means tool-only execution. The model may abandon the tools and answer or explicitly end silently. The complete text and native batch are validated and the raw response is persisted before text delivery. Confirmed text delivery precedes ordered tool execution, and the whole batch settles before another inference. Each result retains its call ID. Unknown sends or effects stop dependent work.

Each foreground Chat task permits at most four dispatched model requests in owner-private chat or three in other private chats, groups and social scenes. Coalesced inputs share the task allowance. Failed responses, invalid formats and retries count. The last request requires a nonempty final reply, and a failed last response ends the task as failed. Plugins declare bounded, result-dependent permissions through `continuations`. Already-loaded admitted tools reuse their native definitions directly. Selecting a fresh tool reserves requests for parameters and a final reply, while terminal tools also reserve a text fallback. Owner-private retrieval fits selection, fuzzy search, optional vector search and final reply into four requests. Other scenes allow fuzzy retrieval. All tools share the scene allowance.

Protocol version, scene, allowance, selector messages, loaded documentation, tool metadata, text receipts and call progress persist per dispatch. Confirmed intermediate text appears in later inference and normal chat history. Safe continuation reuses receipts and tool results. Frozen legacy tasks retain their captured protocol and recovery checks. New inputs create new dispatches without carrying temporary tool instructions into the next retained window. Every request and response is retained in controller records and execution checkpoints.

Provider `reasoning_content` is optional string/null metadata on assistant messages. Selection and native-call responses retain it verbatim in durable tool history, including an empty string, and replay it with its original message through continuations and safe retries. Missing fields stay absent. It is not delivered as chat text or included in ordinary memory material. This applies to every controlled tool, including direct native calls, mixed batches, deferred voice and result-dependent continuations. [DeepSeek thinking-mode tools](https://api-docs.deepseek.com/guides/thinking_mode/#tool-calls) require this replay; enabling thinking must not silently disable tool use. Request, response and restored-history validation all accept the field. See the [schema-37 migration](../migrations/tool-reasoning.md) for correcting saved audio-capability defaults.

The installed `plan_opportunity` plugin manages future judgments through native calls; its timing, capacity and cancellation rules belong to [semantic behavior](semantic-behavior.md#opportunities). Its instructions distinguish committed creation from a promise to send a message. A successful list permits one cancel-only continuation using returned cancellable IDs. Tool stopping leaves committed opportunities with the behavior scheduler.

Final replies carry automatic timer labels that apply after complete reply delivery. Intermediate bodies use the existing reply envelope with an empty thaw list and defer timer labels until the final reply. Intermediate acknowledgements record history and bubble feedback, while memory thawing and final behavior settle once at turn completion. `off` cancels the automatic timer, and tool-created plans retain their independent deadlines. A final voice call carries its own `nextTimer` labels.

QQ group text uses `qq-reply-v2` with the required boolean `replyToTrigger`. With event memory enabled, the QQ object stays inside the memory envelope's `reply`, with memory actions and timer labels in their existing positions. Text emitted during tool rounds also validates this field. Missing or non-boolean values reject the complete message batch. The first visible message owns the reference and mention decision for the entire turn.

The model chooses the boolean independently of incoming mentions. The controller freezes the latest input accepted by Laya for the current Chat call, using receipt order, and owns its message ID and sender. True adds a reference, an @ of that sender, and an ASCII space only to message index 0. False, proactive replies and inputs without a quotable platform message ID produce no prefix. Other bubbles and resumed unsent bubbles receive no repeated prefix. Frozen legacy tasks keep their protocol; private responses use `qq-reply-v1` and `send_voice` retains its standalone behavior. See [QQ replies and recovery](qq-adapter.md#replies-and-recovery) for target validation, history and legacy queued batches.

<a id="management"></a>
## Management

`GET /api/tools` lists public metadata and desired/actual status. `PATCH /api/tools/:id` accepts `{revision,enabled}`. `GET /api/tools/:id/config` returns redacted configuration and editor fields; `PATCH` accepts `{revision,config}`. Writes require same-origin JSON; stale revisions return HTTP 409. Configuration values are validated before saving, and secret fields are excluded from reads and model catalogs.

Enablement is global, while conversation access and service dependencies still restrict available tools. Changing a tool revokes unstarted invocations bound to the old revision. Started invocations retain their implementation and finish before resources are released. Configuration is applied by a serialized restart; new reply tasks bind the new revision. Tools with no editor fields still expose the configuration dialog.

<a id="developing-a-tool"></a>
## Developing a tool

Implement `ToolPlugin` from `src/tool-registry.ts` and register it in the application composition before conversations start. The disposer requires a stopped, drained plugin. The controller owns explicit activation and shutdown. Plugins are delivered with the application; this page does not install arbitrary external packages.

Declare a stable ID, version, display name, short summary, detailed usage, strict configuration schema, defaults and declarative editor fields. Register model-visible instructions in the functional prompt catalog. Keep parameter details out of the summary. `bind(context)` returns a `ControlledTool` for an admitted conversation, or `undefined` when its dependencies or permissions are unavailable. New plugins do not require editing the Chat dispatcher or a role-name whitelist.

A controlled tool declares a parameter schema, effect type, authorization and asynchronous execution. Authorization checks run again immediately before effects. Only `KnownToolFailure` guarantees a failed write has a known outcome; other write failures stop the batch for reconciliation. Return after owned work has settled. Attachment handles, memory namespaces and account confirmation must remain controller-issued and conversation-scoped.

Use `activate(config)` and `deactivate()` for resources; release them only after admitted work drains. Do not put credentials in summaries, detailed usage or normal results. Configuration fields describe string, number or boolean inputs; mark sensitive fields `secret`.

The executable registry and plugin fixture in [tool-turn.spec.ts](../../tests/controller/tool-turn.spec.ts) demonstrates registration, parameter validation, finite cross-tool continuation, configuration conflicts and stopping during execution. Start from that fixture for a new plugin test, replacing the two sample tools with the implementation and explicit authorization.

<a id="verification"></a>
## Verification

Run `pnpm exec vitest run --config vitest.config.ts tests/controller/tool-turn.spec.ts` from the repository root for selector, continuation and drain behavior. Cover invalid arguments and forbidden access before effects, known and unknown failures, cancellation, restart recovery and any declared continuation. Include an owning recorded conversation for changed model-visible behavior.

Compare provider cache-hit and cache-miss usage across repeated requests. Static prompt changes, tool enablement and directory revisions can rebuild the cached prefix. Additional preparation requests cost tokens and time; report those separately from ordinary replies.

The `send_voice` final tool delivers Japanese speech through the current adapter and ends the turn on acknowledged success. It is deferred after other selected tools and receives their results before its sole native call. Its optional timer labels settle with delivery. See [Japanese speech](../../services/tts/README.md) for configuration, pressure relief and failure handling.

<a id="dev-note"></a>

## Dev Note

CountedInference persists the raw response and validates the body and complete native batch before continuation. Only the validated `reply` selected by `is_main_text:true` reaches delivery. Selector JSON stays in model evidence. Intermediate receipts have stable identities, and native history retains accompanying text with its call IDs.

## Conversation command plugins

Tools retain their existing page and `/api/tools` contract. Their revisioned configuration and draining now share `PluginRegistry` with [conversation plugins](plugins.md). [Story mode](story-mode.md) disables executable tools per request without editing the static tool catalog or globally stopping installed tools.
