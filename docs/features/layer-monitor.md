---
kind: reference
description: "Inspect the saved Chat prompt assembly across four scenes."
---

# Layer monitor

[中文](layer-monitor.zh.md)

Open **Layer monitor** in the dashboard drawer, or `/dashboard#layer-monitor`. It reads the saved active preset across owner private, other private, group and social scenes. The header shows the preset, settings revision and read time. Entering the page and pressing Refresh read a new snapshot. There is no polling; refresh failure keeps the previous snapshot and marks it as stale. Existing expanded groups remain expanded across successful refreshes, including shared groups that split into four scene variants.

The main flow runs from static instructions through committed summaries and retained window records to dynamic instructions. Each pseudo-message group starts collapsed and identifies its layer and applicability. Expand a group to inspect ordered `role`/`content` fields. Identical content, order and conditions share one node; different groups occupy four fixed horizontal scene lanes. Internal block identities and management notes do not affect comparisons. Static messages retain their saved order. On narrow screens, scroll the diagram horizontally; the scene lanes remain aligned. All text follows the dashboard theme and language.

Window messages form one expandable group. Raw messages, restored quotes, anchored person notes and scrolling system events remain in their original sequence. The quote and person entries shown inside that group are type templates interleaved at window anchors, not extra messages appended after the entire window. Empty committed memory produces no runtime message. Disabled or unavailable capabilities and scene-specific exclusions are labelled explicitly.

Dynamic values such as `{{Master}}`, time, identities, window material, tool permissions and results remain explicit placeholders. QQ private and non-QQ output examples are mutually exclusive alternatives; QQ groups use `qq-reply-v2` and the frozen group reply target. Behavior guidance is assembled within one system message. A tool decision does not carry native definitions; only the selected-tool parameter phase adds the request's `tools` field.

The background branch shows person summaries, event extraction, historical consolidation and recent summaries from frozen context. Connections identify the optional history-before-recent dependency and results feeding later windows. The tools branch shows selection, usage loading, native invocation and retained results, continuation back to Chat, and successful terminal-tool completion. Connection buttons scroll to their destination group. These are assembly templates, not execution status or an exact request for a specific conversation.

## Read-only API

`GET /api/layer-monitor` takes no parameters and returns one validated snapshot: `revision`, `readAt` (Unix milliseconds), `preset`, `chatEnabled`, grouped `rows` with scene variants and applicability states, and labelled `edges`. Native tool definitions are separate from message arrays. Responses use `Cache-Control: no-store` and the normal loopback dashboard origin restrictions. Other methods are unsupported.

The controller validates saved settings and the returned projection; the browser validates the HTTP response before displaying it. Inspection uses the production preset and registered functional-prompt renderers. It does not read private messages, attachments or model request evidence, prepare windows, create conversations or analysis tasks, invoke models or tools, or update durable records. Runtime availability of behavior and the voice tool is read without starting either capability. There are no new settings or schema migrations. The chat settings editor retains its independent draft preview and unsaved-navigation guard.

See [Chat context](chat-context.md), [Tools](tools.md) and [Person memory](person-memory.md).
