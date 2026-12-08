# Conversation plugins

[中文](plugins.zh.md) · [Tools](tools.md) · [Story mode](story-mode.md)

Open **Plugins** in the dashboard sidebar (`/dashboard#plugins`). Conversation plugins are shipped with the application. The page manages their revisioned settings and lifecycle; it does not install external packages or execute administrator-supplied code. Existing model tools retain their separate Tools page and APIs.

The plugin list uses the Tools page’s searchable cards, action menus and enable switches. The card switch controls activation; saving configuration preserves the enabled state. Open **Configure** from a card menu to edit on a full page. **Story sessions** opens a separate record page; the list neither displays nor loads those records. Saving keeps the configuration page open, and Back or tab navigation protects unsaved edits.

## Configuration and API

Story mode is initially disabled. Enable its scene categories and select individual conversations from its allowlist. Both conditions must match; an empty allowlist admits no conversations. Settings use stable adapter-owned conversation IDs, so two bot accounts or groups do not share permission accidentally. Saving is explicit, and stale revisions return HTTP 409 without overwriting the draft. Unsaved edits are protected when navigating away.

| Method and route | Behavior |
| --- | --- |
| GET `/api/plugins` | Installed plugin metadata, enabled state and lifecycle state |
| GET `/api/plugins/:id/config` | Redacted configuration, revision and declarative fields |
| PATCH `/api/plugins/:id` | Strict `{revision,enabled?,config?}`; same-origin JSON required |
| GET `/api/plugins/story-mode/sessions` | Latest 200 durable story states, activity times and end reasons |

Prompts use the existing Chat settings → Functional prompts editor. Plugin metadata and runtime history remain distinct from model-visible instructions. The dashboard uses typed Chinese and English text.

Story mode omits the ordinary active tail and places its instruction between the original window and the story transcript. Closing summarizes only that story and returns one mood delta in the same summary request. Diary replacement, completion and mood accumulation commit atomically. The diary rolls with the ordinary window as one message; mood snapshots retain the existing 32-message interval. New stories use internal protocol version 2, while frozen legacy tasks resume their original format with existing tables and management APIs. See [Story mode](story-mode.md).

## Developing a command plugin

`PluginRegistry` owns shared registration, revision checks, validated configuration, serialized activation and draining. `ToolRegistry` extends it with controlled tool authorization. A conversation plugin implements `ConversationPlugin`, registers literal slash commands and returns a fixed notice from `intercept`. Register it in application composition before adapters start. Duplicate plugin IDs or command strings are rejected.

The controller calls the interceptor in the incoming-message transaction after adapter authorization and deduplication. The result is `null` to continue or a consumed command with fixed feedback. Consumption, raw-message retention and command ownership commit atomically. Feedback uses ordinary durable delivery, including its unknown-send protection, and is excluded from model context and memory pressure. An installed but disabled command still consumes its reserved spelling and reports that it is unavailable. Arbitrary slash-prefixed text is not interpreted as a command.

Only standalone text, trimmed at its ends, optionally accompanied by an @ of the receiving bot, matches. Quotes, attachments, other mentions and longer sentences do not invoke commands. QQ recognizes commands before media preprocessing while keeping them in its ordered receipt queue. Internal and social inputs share the same controller admission path.

Handlers are trusted application code. Model output, file contents and quoted text cannot register commands, choose an executable or grant permissions. Long-running work belongs to a durable runtime rather than the receipt transaction. Preserve original messages, model evidence and accounting; represent altered future context with owned replacements. See the synthetic controller and browser tests for executable examples.
