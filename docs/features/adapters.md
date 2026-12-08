---
kind: reference
description: "Manage built-in adapters and permanently removable isolated debug conversations."
---

# Adapter plugins and debug conversations

English | [中文](adapters.zh.md)

## Summary

Open **Adapters** in the dashboard to enable or disable built-in plugins and manage isolated internal debug conversations. The permanent Companion entry always opens the existing main conversation. Debug history, memory, attachments and model evidence never enter that main conversation.

## Table of Contents

- [Manage conversations](#manage-conversations)
- [Plugin interface](#plugin-interface)
- [HTTP interface](#http-interface)
- [Permanent deletion and persistence](#permanent-deletion-and-persistence)

<a id="manage-conversations"></a>
## Manage conversations

Both adapters open their configuration in the dashboard main content area. Use **Back to adapters** at the upper right or click **Adapters** in the left navigation to return to the plugin list, including when the navigation is collapsed.

Open the internal adapter configuration to see the protected main conversation and named debug conversations with creation time and state. Creating a debug conversation starts with empty history and memory while using the current global persona, model and chat parameters. Conversations persist until manually deleted.

Opening a debug row adds one temporary named child below Companion and displays its chat. Opening another replaces that child. Returning to the main conversation, entering another panel page or refreshing removes the child; switching applications or browser tabs does not. Closing navigation neither deletes the conversation nor cancels its reply. Drafts and asynchronous results belong to the selected conversation.

Disabling the plugin rejects new input, cancels its queued and active replies and source-owned analysis, and waits for owned operations. History and already delivered replies remain readable. Re-enabling accepts new input without replaying cancelled work. Conversations share quota and independent Chat/analysis lanes as defined by [sticker processing](sticker-cache.md#frozen-input-and-analysis).

The optional QQ provider supports friend private chats and explicitly enabled groups. [QQ messages and speech](qq-adapter.md) owns media, notices and reply behavior. Its process/login controls, verified account links and isolated event libraries are defined by [event memory and services](event-memory.md). Open QQ configuration to edit the owner account, enabled groups and participation probability through `/api/adapters/qq/config`. Saving keeps the page open; failed saves and automatic status refresh retain the draft. Leaving the page discards unsaved edits. Each QQ conversation has its own initially collapsed, read-only history with a private/group label. Expand it to load messages and subscribe to updates; collapse it to stop updates while retaining loaded pages. Several conversations can stay expanded, with bounded scrolling, older-message pagination and independent retry controls. QQ configuration does not create internal debug conversations.

<a id="plugin-interface"></a>
## Plugin interface

The controller registers application-delivered `AdapterPlugin` providers with identity, display information, version, capabilities, configuration schema, a conversation factory and start/stop operations. Registration returns a disposer. The registry owns persisted enablement and separately reports starting, running, stopping, stopped or failed runtime state.

`ConversationService` provides scoped history, attachments, receipts and scheduling using provider-supplied identities. The internal plugin supplies local input and delivery. The agent runs inside the controller; adapters cannot execute arbitrary host commands. External package installation is unavailable.

Every provider declares `capabilities.stickerClassification`. Image segments preserve the original attachment and declare `data.mediaKind` as `image`, `sticker` or `unknown` from native platform metadata. Providers without reliable classification use `unknown`; filenames, dimensions and MIME are insufficient. Route declared stickers through the shared [matching and description service](sticker-cache.md), retain per-occurrence projection decisions, and keep current-conversation checks for attachment reads and sends.

<a id="http-interface"></a>

## HTTP interface

All routes use the existing loopback origin. POST, PATCH and DELETE require same-origin JSON. Conversation IDs are server-issued; every scoped operation checks adapter ownership and live conversation state.

| Method and route | Result |
| --- | --- |
| GET `/api/adapters/` | Plugin declarations, configuration, desired and runtime state |
| GET/PATCH `/api/adapters/internal/config` | Read configuration or set `enabled` and optional `config` |
| GET/POST `/api/adapters/internal/conversations` | List metadata or create with `{ name }` |
| DELETE `/api/adapters/internal/conversations/:id` | Accept permanent deletion and return durable progress |
| GET `/api/adapters/internal/conversations/:id/deletion` | Pending, running, failed or completed deletion state |
| `/api/adapters/internal/conversations/:id/{status,history,send,upload,attachment,cancel,events}` | The [companion operations](companion.md#http-interface), scoped to this conversation |

Existing `/api/companion/` routes remain main-only aliases and accept no conversation selector. Request-ID deduplication and SSE cursors are conversation-scoped. Deleted conversation reads return `410 CONVERSATION_GONE`; deletion in progress rejects new operations. Main-conversation deletion is prohibited in the backend.

<a id="permanent-deletion-and-persistence"></a>
## Permanent deletion and persistence

Permanent deletion has no archive or recovery action. After confirmation, it blocks admission, cancels only the selected debug conversation and drains its executions and file operations. A durable job removes its history, memory, projections, uploads and extraction text, tasks, receipts, events, model bodies, owned execution metadata and exact Session directories. File ownership is recorded before content is written or a child starts. Configured storage roots and link checks constrain file removal.

Failures remain visible with a retry action. Restart resumes unfinished deletion without model replay. A deletion completes only after every owned file and content record is removed; uncertain process shutdown or file ownership stops it for inspection. Other open tabs return to the main conversation and discard deleted-session drafts.

Content-free request times, models, counts, provider token usage and deletion audit remain. Call details contain a `contentDeleted` marker; the request list displays Content deleted. Main-conversation evidence and unrelated files are permanent and are never selected by debug cleanup.

Controller SQLite persists plugin configuration, main/debug conversation metadata, composite conversation/request receipts, execution/call/metadata/file ownership and resumable deletion jobs. The [controller reference](controller-reference.md#database-and-observations) defines the current data version. Released DSH Session generations are unchanged. Debug-conversation upgrade and rollback requirements are in the [upgrade guide](../migrations/v1.0.0.md).

## Dev Note

Adapter tests cover isolated admission, disablement, deletion recovery, protected main records and retained usage. Browser and real-model acceptance use explicitly created debug conversations.
