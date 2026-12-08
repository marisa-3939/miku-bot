---
kind: reference
description: "Understand shared person summaries, reply-time injection and thirty-day local reference context."
---

# Person memories and historical replies

English | [中文](person-memory.zh.md)

## Summary

Miku remembers non-owner participants through a description, an overall impression and recent impression changes. Linked accounts share one summary across conversations and platforms inside their memory namespace. Debug libraries remain isolated. The owner and Miku have no person summaries.

Person summaries use a combined soft target of 200 tokens. Descriptions distinguish known facts from self-reports. Impressions express Miku's attitude; recent changes preserve new evidence, including a transition from friendliness to hostility, rather than repeatedly reinforcing an old favorable impression. Current explicit behavior takes precedence over old goodwill.

## Table of Contents

- [Threshold summaries](#threshold-summaries)
- [Reply windows](#reply-windows)
- [Local historical references](#local-historical-references)
- [Identity and administration](#identity-and-administration)
- [Configuration and APIs](#configuration-and-apis)
- [Dev Note](#dev-note)

<a id="threshold-summaries"></a>
## Threshold summaries

When an over-threshold Chat request publishes its asynchronous refresh group, the controller freezes and groups the complete old window's original incoming messages by canonical person. A person qualifies with more than five messages or more than fifty non-whitespace Unicode characters. Successful speech transcription contributes text; quoted bodies, file contents, system notices and supplemental replay do not. Bot messages never qualify. A deletion restricts qualification to newer receipts.

The summary sees the complete interaction and the person's previous revision. Processed receipt cursors are separate for each person and conversation, so unseen older interactions in another conversation can add facts without reversing newer impressions. Repeated material does not become new evidence. All eligible people are processed in batches, eight people per batch by default. Startup, configuration rebuilds, inspection and quiet event-memory maintenance do not summarize people or backfill the database.

Each qualifying person batch is an independent child of the window refresh group. Analysis uses counted `personSummary` inference and the existing retry deadlines beside Chat, with at most five global analysis requests. Conflicting person writes serialize and optimistic revisions prevent stale replacement. Success commits normally while retained notes remain unchanged. An exhausted child freezes unfinished group work; ordinary Chat continues and the next new turn may roll over. Completed children are not repeated by manual group recovery. Unknown execution outcomes stop automatic retries.

<a id="reply-windows"></a>
## Reply windows

After semantic admission, the controller inserts memories for selected incoming authors and their directly referenced authors. It never follows that reference again to select more people. Missing summaries are omitted. Existing notes keep their insertion positions and revisions until their anchors roll out; ordinary summary updates and identity merges do not replace them in place.

For A replying to B, the order is retained history, any restored reference block, A's memory, B's memory, A's message, then active instructions. A person already represented in the window is not inserted again, including through another linked account. Each note follows its original-message anchor out of the window and occupies zero counted slots.

An automatic private reply recalls the non-owner peer when its note is absent, before the current proactive trigger record. Automatic group replies add no person memories. Active instructions identify verified linked accounts so a new alias can use a retained old note without inserting it again. The ordered entries, source bodies, rendered notes, clock, receipt cutoff and access generations are persisted for retries and restarts. Explicit deletion or identity remapping stops affected frozen continuations.

<a id="local-historical-references"></a>
## Local historical references

The controller resolves exact reply IDs only in locally stored history of the same conversation, through the reply's frozen receipt cutoff. It does not fetch missing platform history or infer authors from names or quoted text. A known author's person summary remains usable even when the referenced body is too old to restore.

A directly referenced message outside the window can restore its previous three messages, itself and its next message. Every included body must be within the preceding thirty days at the frozen clock and no later than that clock. Neighbors follow receipt order; missing or expired neighbors are omitted. Each complete block occupies one counted window slot, regardless of its number of source messages.

Messages in that neighborhood may contribute their immediate referenced bodies once more. These secondary bodies use the same age and cutoff checks and stay in the same block. No further expansion occurs. IDs already visible or restored are deduplicated. Restored sources preserve authors, times and references, remain historical material, and never trigger semantic admission, delivery or person qualification as new input.

Images retain the ordinary vision or cached-description policy. Voice uses existing transcription and files retain local handles. Missing attachments produce unavailable markers; restoration does not download, transcribe or analyze media again. Attachment access is restricted to the exact sources in the admitted reply window and ends when they leave it.

<a id="identity-and-administration"></a>
## Identity and administration

Confirmed identity binding selects the complete newer person revision in the same transaction as the account remap. SQLite's global revision order resolves equal timestamps. Fields are not blended. Unlinking starts the detached account's new person empty; the remaining person keeps its summary. Existing event-search access still follows its source-based rules in [event memory](event-memory.md).

Dashboard → Memory → Person memories searches canonical people, accounts and display names, displays linked accounts and the three dimensions, and supports revision-checked editing and deletion. A conflict retains the draft and offers Reload. Archived person tasks share the existing task detail and retry controls. Dashboard → Models configures the separate person-summary model and reasoning selection; its default follows Chat.

Deletion removes the current active note and records both a receipt cutoff and an invalidation revision. Old tasks and overlapping pre-deletion messages cannot recreate it. New messages must independently reach the configured threshold. Normal conversation clears retain shared person summaries; explicit debug deletion removes only its isolated namespace. Original completed request evidence remains available.

<a id="configuration-and-apis"></a>
## Configuration and APIs

Chat behavior settings own `personMemory` and `quoteContext`, saved through the existing revision-bound Chat settings API. `personMemory` defaults to `{enabled:true,tokens:200,minimumMessages:5,minimumCharacters:50,batchPeople:8}`; both minimums use strict greater-than comparisons. `quoteContext` defaults to `{enabled:true,maximumAgeMs:2592000000,before:3,after:1}`. These settings do not schedule deletion of old data.

`GET /api/memory/people` accepts `namespace`, `query` and `offset`, returning up to one hundred summaries with accounts. `GET /api/memory/person` accepts `namespace` and `person`, returning current state, accounts and revisions. Same-origin JSON mutations use `/api/memory/person-edit` and `/api/memory/person-delete` with `{namespace,person,revision}`; edit also requires `patch:{description,impression,recentChange}`. Stale writes return `409 PERSON_MEMORY_CONFLICT`.

The conversation context API additionally returns ordered `entries` and `windowCount` for entry-based windows. Entry kinds are `message`, `quote` and `person`, with respective slot costs of one, one and zero. Full history remains a separate original-message listing. Summary, person-material and quote-material instructions appear independently in Functional prompts and the assembly preview.

<a id="dev-note"></a>
## Dev Note

SQLite upgrades monotonically; legacy frozen replies retain their reader and request hashes. The current entry list and each frozen reply retain their own ordering. Tests cover thresholds, identity selection, optimistic commits, deletion, quote bounds and counted replay; the `miku-chat` recorded Session checks the actual model-visible order through the supported profile. Real-provider observations and production delivery require separate evidence.
