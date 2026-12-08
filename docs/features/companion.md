---
kind: reference
description: "Use the fixed internal conversation, durable messages, attachments and native chat execution."
---

# Internal companion

English | [中文](companion.zh.md)

## Summary

The internal adapter exposes one durable conversation at `http://127.0.0.1:31080/dashboard` with the default console port. The controller owns messages, memory, counted model work and local delivery. The dashboard uses independently maintained frame, theme, Markdown, composer and settings components. `/` redirects to the dashboard; `/old` and its resources return 404.

## Table of Contents

- [Configure and use](#configure-and-use)
- [HTTP interface](#http-interface)
- [Import and persistence](#import-and-persistence)
- [Stop and recovery](#pause-and-recovery)
- [Dev Note](#dev-note)

<a id="configure-and-use"></a>
## Configure and use

Configure the native runtime through `application.agent` and supply absolute `html`, `javascript` and `css` paths in `console.dashboardAssets`. The internal adapter owns the fixed main conversation; optional QQ access is configured separately through [event memory and services](event-memory.md). Self-evolution remains retired. See [operations](operations.md) for startup and [runtime ownership](controller-reference.md#runtime-ownership) for the local process.

Internal chat needs model-channel credentials, its database, attachment directory and built frontend assets. It has no OneBot credential, QQ account, NapCat listener, Docker image or business-plugin artifact requirement. `application.companion` configures event polling, event batch size, history page size, text/attachment limits and optional one-time `importConversation`; the source schema owns defaults.

Enable replies and edit behavior, presets and functional prompts through `/dashboard#chat-settings`; manage API channels and function models at `/dashboard#models`. Changes govern later admitted work; existing replies and summaries retain their resolved model and effort. New input waits behind the current reply batch. Stop cancels that batch while preserving accepted history and committed replies.

Send text, supported raster images, TXT, Markdown, CSV, text PDF, DOCX or XLSX. Files use built-in local extraction through the conversation-scoped `read_files` tool. Audio and dynamic business plugins are unavailable. Unsupported or damaged files retain an explicit failure rather than becoming instructions or executable input.

Use [adapter management](adapters.md) to enable the internal plugin and create isolated debug conversations. The main entry stays fixed; debug navigation and permanent deletion follow that reference.

<a id="http-interface"></a>
## HTTP interface

Routes below `/api/companion/` bind to the loopback console origin. Mutations require same-origin JSON. The server selects the fixed conversation; callers cannot select another conversation. Responses exclude credentials, execution leases and attachment paths.

| Method and route | Request | Result |
| --- | --- | --- |
| GET `status` | None | Conversation, epoch, model, retired/disabled flags, work, memory and event cursor |
| GET `history` | Optional positive `before` and `limit` from 1 to 500 | Ordered page, older-page cursor and latest receipt sequence |
| POST `send` | UUID `requestId`, `text`, optional UUID `attachments` | Durable receipt; changed input with the same ID rejects |
| POST `upload` | Display `name`, `mime`, canonical `base64` | Owned opaque attachment handle and display metadata |
| GET `attachment` | UUID `id` | Owned raster preview or document download |
| POST `cancel` | Empty object | Completion after the current reply stops |
| GET `events` | Optional `after` or `Last-Event-ID` | Durable SSE `change` notifications and `status` snapshots |

`PlatformMessage` carries branded adapter, conversation, message and participant IDs, explicit role, time and segments. `ConversationChat` admits input and serializes generation/delivery. Access and delivery providers own platform policy. Conversation IDs do not grant permission to access another platform or send QQ messages.

<a id="import-and-persistence"></a>
## Import and persistence

`application.companion.importConversation` selects the source once. Import copies its complete visible context and latest tail, preserving order, time, source identity, reply references and participant mapping. It does not copy queued tasks, retries or delivery batches, and does not generate a response. Available immutable files receive new conversation-owned handles; missing files retain an unavailable marker. Original chat records remain stored.

The conversation registry is the import receipt: restart and context clearing never reimport old history. A seed-window marker retains the complete import on first preparation before ordinary retention and summary rules apply. The [controller data migration](controller-reference.md#database-and-observations) preserves chat records while removing evolution state; it does not rewrite released DSH Session generations.

Internal delivery commits message insertion and progress in one transaction, using dispatch identity plus batch index. Closing a browser, repeating input or restarting cannot reinsert committed replies. Summaries, fixed request context, retry deadlines and counting follow [chat behavior](chat-context.md#conversation-memory). History, attachment bytes, full requests/responses, usage and Session records have no automatic expiry.

<a id="pause-and-recovery"></a>
## Stop and recovery

Self-evolution and dynamic plugins are permanently retired. Chat summaries, retries and model discovery continue independently. Legacy evolution mutation routes return `410 EVOLUTION_RETIRED`; no prior approval or release can enable them. Overview manages explicitly configured NapCat and vector services; it cannot start a runtime updater.

Before replacing the application or restoring data, stop admission, drain work and verify controller/child exit. Use a consistent SQLite backup and matching configuration. Newer controller schemas cannot be opened with older software. Unknown model results, tool effects and process cleanup remain visible and stopped for inspection; recovery does not silently replay them.

<a id="dev-note"></a>
## Dev Note

Controller tests cover replay, isolation, local delivery and cancellation. Recorded responses verify composition without real inference. Native production acceptance additionally requires an actual internal reply, permanent-data checks and two restarts.
