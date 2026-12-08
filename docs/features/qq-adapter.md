---
kind: reference
description: "Receive QQ media and notices, operate local SenseVoiceSmall recognition, and inspect acknowledged replies."
---

# QQ messages and local speech recognition

English | [中文](qq-adapter.zh.md)

## Summary

The optional QQ adapter receives friend private chats and explicitly enabled groups through NapCat. Open Adapters to configure its owner account, groups and ordinary-message participation probability, and to browse conversation history. Open Overview to manage the local speech service. Internal chat remains an independent adapter.

The QQ / NapCat card in Overview shows the process and QQ sign-in status. If the session expires or QQ goes offline, the card prompts you to use **QR login**. It also shows sign-in progress, reconnection and failures to read login status. The QQ connection indicator reports whether the controller's OneBot adapter is connected. The dashboard requests a QR image when you open or refresh QR login.

QQ tool selection and message formatting follow the shared [Chat tool protocol](tools.md). Each `messages` element creates one bubble; multiple `segments` remain inside that bubble.

## Table of Contents

- [Messages and notices](#messages-and-notices)
- [Install speech recognition](#install-speech-recognition)
- [GPU lifecycle](#gpu-lifecycle)
- [Replies and recovery](#replies-and-recovery)

<a id="messages-and-notices"></a>
## Messages and notices

Text, mentions and reply references keep their original order. Images and image stickers become conversation-owned attachments. Native `sub_type` identifies pictures and stickers for the shared [sticker cache](sticker-cache.md); first occurrences keep image input and later repeats can use explicitly marked descriptions. Animated originals remain sendable and use a static PNG model preview with SHA-only reuse. QQ faces retain their ID and available name; an unmapped name is explicitly unknown. Video and merged forwards remain placeholders. Group uploads and private file messages follow the same file policy.

Voice is downloaded through NapCat, converted locally to mono 16 kHz audio, and transcribed by SenseVoiceSmall. History, model input and memory retain a voice-source marker and the original attachment association. Language and recognition tags are separate metadata, not user-authored text. Empty audio and download, decoding or recognition failures become explicit markers under the ordinary message-selection rules.

TXT, Markdown, CSV, TSV, JSON, JSONL, LOG, configuration text and common source files accept strict UTF-8 or BOM-marked UTF-16. A file containing at most 2,000 Unicode characters enters as complete text with its filename. A longer file contributes only a filename and an oversized-file notice; its first 2,000 characters are not included. Other files remain placeholders. The file-reading tool cannot bypass this QQ limit. Original downloaded files follow the existing permanent-retention policy.

Poke notices preserve the actor and target and enter as ordinary messages. They do not count as mentions and have no separate response probability or automatic return-poke policy. Events without a platform ID receive a local ID; exact deduplication of indistinguishable poke notifications is unavailable. Bot-originated notices do not trigger another reply.

Recall notices retain the original content. Recalling a message that triggers the current merged reply cancels generation, continuations and unsent reply parts; unrelated queued input continues. A historical background-message recall does not cancel the active reply. Before the next reply, the controller appends a persisted recall notice after the retained context without rewriting cached message projections. Already dispatched operations still require their actual acknowledgement; they cannot be unsent by cancellation.

<a id="install-speech-recognition"></a>
## Install speech recognition

Install Python 3.12, an NVIDIA CUDA-capable driver and FFmpeg, then run from the repository root:

```sh
python services/asr/provision.py --runtime C:/Miku/runtime
```

The installer creates an isolated Python environment, pins the CUDA PyTorch and FunASR dependencies, downloads a revision-pinned official SenseVoiceSmall checkpoint, and writes file hashes plus installed dependency versions. It writes `config/sensevoice-asr.json` and a private token file. Merge the generated `config/sensevoice-asr.service.json` object into the controller configuration at `application.services.asr`, then restart the controller through its existing launcher. Installing alone does not change controller enablement. Overview must report a configured ASR service; its model loads on the first transcription.

The API listens on `127.0.0.1:31883` by default and requires its private bearer token. `GET /status` reports model, queue, GPU and unload state. `POST /v1/audio/transcriptions` accepts an `application/octet-stream` audio body and an `X-Request-ID` diagnostic identity; the JSON response includes `text`, `language`, `tags`, `model` and `status`. `POST /shutdown` stops admission and drains owned work. Credentials and local paths never enter model context.

Set the ASR configuration's `maximumBytes` to the controller's `maxAttachmentBytes` when changing that limit. Defaults are 20 MiB, five minutes per audio item, 32 accepted items and a 120-second processing deadline. `requestTimeoutSeconds`, `maximumSeconds`, `queueLimit` and the adapter's `mediaTimeoutMs` are deployment settings. Keep the adapter timeout at least as large as the intended queue and processing allowance. Temporary decoded files are removed after success and failure; originals and completed transcriptions remain attached to their source conversation.

Configure `application.services.napcat.mediaRoots` with the explicit NapCat download/cache directories when media APIs return local filenames. Files outside those real directories are denied. HTTPS downloads accept the native QQ host `multimedia.nt.qq.com.cn` and the `qq.com`, `qpic.cn` and `gtimg.cn` domains and their subdomains; every redirect is checked again. Download size uses the controller attachment limit. A download failure appears on that segment while neighboring text remains available.

<a id="gpu-lifecycle"></a>
## GPU lifecycle

One worker performs CUDA recognition. It loads on demand and exits after five idle minutes. Status polling does not load it. The service never silently switches to CPU. Process exit is confirmed before the next worker is created.

GPU pressure uses the existing vector-service policy: 512 MiB growth within three seconds, 90% memory occupancy, or 90% utilization for five seconds while ASR is not computing. Loading samples are excluded. Accepted requests finish, then the worker unloads once the queue is empty. A new request can load it again even while pressure remains high. The `idleSeconds`, `pressureGrowthMiB`, `pressureGrowthSeconds`, `pressureMemoryRatio`, `pressureUtilization` and `pressureUtilizationSeconds` fields control these thresholds. Monitoring failure remains visible and idle unloading continues.

<a id="replies-and-recovery"></a>
## Replies and recovery

Private chats use NapCat `set_input_status` after the reply batch begins actual Chat inference, through its generation, retries and delivery. Status renews every five seconds and clears when work ends, is cancelled or the adapter stops. This API supports private chats only; group work does not send private input status. `typingEnabled` defaults to `true`; `typingPollMs`, `typingRefreshMs` and `typingTimeoutMs` default to 500, 5,000 and 3,000 milliseconds in `/api/adapters/qq/config`. Input status is transient: failures are audited without blocking chat, disconnects stop renewal, and reconnects derive fresh status from current tasks rather than replaying a durable delivery. The recipient's QQ client controls its visible presentation.

QQ private final responses use `qq-reply-v1`; new group responses use `qq-reply-v2`. Both contain ordered messages with text, image attachment IDs and QQ face IDs. With event memory enabled, that object occupies the existing memory envelope's `reply` field. Legacy text replies remain readable. Images must belong to the current conversation and retained window. The complete batch is validated before sending. No image search or external image library is mounted. Ordinary reply segments reject audio; outgoing voice uses `send_voice`.

### Group reply references and mentions

Every new group final response includes the required boolean `replyToTrigger` alongside `brief` and `messages`:

```json
{"version":"qq-reply-v2","brief":"Reply to the participant","replyToTrigger":true,"messages":[{"segments":[{"type":"text","text":"First message"}]},{"segments":[{"type":"text","text":"Second message"}]}]}
```

The model decides whether to quote and mention independently of whether the incoming message mentioned the bot. It supplies only the boolean; the controller owns the original message ID and sender. A missing or non-boolean field, or an invalid message segment, rejects the whole batch before any message is sent.

After Laya admission, the controller freezes the latest message by receipt order among the inputs accepted for this Chat call. That same target appears in the model's reply instruction and owns delivery. Rejected inputs and messages arriving during generation cannot replace it. A proactive turn or a notice without a quotable platform message ID has no target and is delivered without a reference or mention.

When the effective choice is true, only message index 0 receives a native `reply` segment, an `at` segment for the original sender, and an ASCII space before its original content. This also applies when the first content is an image or QQ face. False leaves every bubble without the prefix. The controller verifies the target's conversation, sender and recall state before sending. Full segments are persisted before dispatch and retained in history after acknowledgement.

Retries and restart recovery retain the frozen target and original message indexes. Resuming at the second bubble never adds another reference or mention. Frozen legacy tasks keep their original protocol; old queued batches honor their saved mention choice only for message index 0, insert the space, and do not add a reference. Private replies and standalone voice retain their delivery behavior. This protocol change adds no settings or database tables and does not rewrite historical messages or Session generations.

Explicit private/group poke calls use a caller-owned idempotency identity and a durable action receipt. Their success does not require a fabricated message ID. The adapter provides this ability without an automatic return-poke policy. QQ management history is read-only; the browser does not author messages as a QQ participant.

Each incoming message is persisted before asynchronous media work. Completed segment results are checkpointed; message order and selection survive restart. A receipt and its normalized message commit together. Confirmed sends are never replayed. Explicit transport rejection is failed, while missing acknowledgements are unknown and require inspection. The [upgrade guide](../migrations/v1.0.0.md) describes the SQLite migration. [Adapter management](adapters.md) owns conversation administration and [event memory](event-memory.md) owns memory access.

Input status starts only when the reply batch begins its first scheduled Chat gateway call. Laya admission, batch coalescing, context preparation and initial model queueing remain silent. The started batch keeps its indicator through continuations, retries and delivery; unrelated queued batches do not extend it. The process-local start marker is discarded on restart. Background summaries and memory calls cannot start it.

Outgoing Japanese voice uses the platform-neutral [speech tool and service](../../services/tts/README.md). QQ checks `can_send_record`, sends a standalone native voice message, and stores the synthesis input directly with its voice marker; ASR applies only to incoming recordings.

## Dev Note

Loopback WebSocket tests verify adapter behavior without contacting QQ. The ASR smoke uses the installed CUDA service and official checkpoint samples; neither is evidence of live QQ voice conversion or delivery. Those require a named test private chat and group.

[Semantic and proactive behavior](semantic-behavior.md) owns reply admission, autonomous opportunities, sleep and service degradation.
