# Miku Bot architecture

[中文](architecture.zh.md)

The Windows controller owns credentials, SQLite, adapters, scheduling, controlled tools and local service processes. The React dashboard uses same-origin HTTP APIs. Optional Python services provide ASR, synthesis, vectors, image features and behavior analysis; only administrator-configured executables can start.

## Agent execution

Input becomes a conversation-owned durable job. Context preparation freezes model selection, settings, history and tool catalog. AgentRunner and CountedInference run in the controller, with one independent Chat lane and an analysis pool of up to five lanes for window refresh groups; ordinary background work remains limited to one concurrent request. Each step checks authorization, prepares the request, reserves its budget and records its body before one provider call. The raw response is retained before complete tool-batch admission. A step may deliver validated intermediate text before an admitted tool batch, or finish with a reply or explicit silence. Foreground Chat shares four dispatched attempts in owner-private chat and three in other scenes, including failures. The last request requires a final text response. There are no framework processes, SDK transport or local model-broker HTTP endpoints.

Tools execute only through the controller registry and batch owner. All arguments are checked before the first effect. Results preserve call IDs and are reused on safe continuation. A final voice tool may complete delivery without another model call. Ordinary text never executes as a command. The durable job owns finite retries; the provider and agent add none.

Chat checkpoints reference the exact counted record prefix. A successful delivery acknowledgement activates short-summary pressure and makes a sliding window eligible for middle-memory analysis. The controller bounds a window beyond 256 real receipts to the latest 128 before preparing media. Acknowledged slides publish one middle pack ending at the delivered reply. Each generation pins its summary prefix. See [reply-driven memory](features/chat-participation.md).

Laya uses GPU, RAM-cache and fully unloaded residency. GPU pressure drains a fixed admitted cohort before RAM suspension; new pressured work waits at most 20 seconds. CPU memory holds weights but never runs inference. RAM pressure evicts the worker.

## Storage and shutdown

Foreground Chat maintains a shared [five-dimensional mood](features/chat-emotion.md). Terminal delivery or explicit silence settles a sparse delta once. Per-conversation request checkpoints publish window snapshots after 32 real messages. Validated metadata uses existing SQLite storage and isolates debug conversations.

SQLite stores messages, requests/responses, usage, tool progress, memory, delivery receipts and execution checkpoints. New executions use engine `miku`; old DSH/OpenCode executions remain readable but cannot resume. Existing Session files retain their original bytes. Debug deletion follows explicit conversation ownership and keeps content-free accounting.

Shutdown closes admission, cancels work, waits for network/tool/service settlement, then closes SQLite. Uncertain model requests, tool effects and sending acknowledgements remain stopped. Cancellation is not evidence that an external operation never happened. Schema versions increase monotonically; release versions and build fingerprints are independent.

Before opening SQLite, native startup reserves a Windows named pipe derived from the canonical database path. A second controller is rejected even with a different console port. The application releases ownership after SQLite closes; Windows also removes the pipe when its process exits. This is an operating-system lease, not a persistent lock file. See [Node IPC lifecycle](https://nodejs.org/docs/latest-v24.x/api/net.html#identifying-paths-for-ipc-connections).

## Repository ownership

`src/` owns server behavior and shared types; `web/` owns dashboard and independent UI components; `services/` owns local Python services; `scripts/` owns build, checks and installation; `tests/` owns portable behavior, UI and recorded response replay. Historical JSONL generations under `snapshots/` are immutable data, not executable framework dependencies.

Future capability services may integrate through the existing controlled-tool abstraction. This release defines no DSH extension transport, package, placeholder switch or remote execution permission.

## Optional persona memory

The [persona route](features/persona-memory.md) retains existing Chat and memory analysis, adds transactional summary submissions, and serializes persona decisions per namespace. Scoped guidance generation reads authorized source state only. The 64/128 source-summary window, current facts, pending submissions and conversation guidance have independent durable versions. Persona maintenance uses background inference and never occupies the Chat lane; shutdown cancels and settles it before SQLite closes. The feature defaults to disabled.

Schema 33 persona work is single-attempt. A failure retires its original request and discards the namespace queue through durable cutoffs; later arrivals use a new queue generation. Skipped coverage is separate from successful coverage. Unknown outcomes are never resent, and retained evidence is preserved. Guidance invalidation schedules deduplicated background refreshes; subsequent new Chat turns adopt replacements.

Schema 34 compiles summary-only text blocks with short local evidence references. One long and four middle blocks are separate from the retained source window. Legacy contexts require an explicit administrator seed and empty-window cutover.

Schema 35 binds counted Chat requests to confirmed outbound receipts, separate successful/skipped coverage and original guidance positions. An admitted cold Chat waits for authorized guidance before freezing its input. Passive conversation traffic does not dispatch short summaries, Chat middle summaries or idle-session guidance.


Schema 36 adds [classified retries](features/inference-retries.md): at most three provider retries in total, with at most one output correction sharing that allowance. Persona queues retire only after the operation finally fails. A truncated normal 16k request may use 24k for its correction.

Schema 37 corrects exact retired audio-capability defaults in live settings. The shared [tool protocol](features/tools.md) retains provider reasoning metadata across selection, native calls, continuations and safe recovery. Historical requests and frozen settings remain unchanged; see [migration](migrations/tool-reasoning.md).

## Conversation plugins

Schema 38 adds [conversation plugins](features/plugins.md) and [story mode](features/story-mode.md). Command admission precedes model work and uses the shared revisioned plugin lifecycle. Story sessions own frozen request framing and source membership; the effective-context view installs one diary replacement while preserving raw evidence and accounting. Story replies and notices do not activate normal memory, mood or proactive work. Internal protocol 2 excludes the ordinary active tail and shares normal static framing on cold entry. Its closing task atomically installs one rolling diary, completes the story and settles one mood delta; normal snapshot counting treats the diary as one message. Existing tables and frozen legacy request formats remain supported.

Schema 39 installs one owner-private intimacy block in every saved preset's owner-private scene. It keeps Miku shy while accepting explicit conversation from the owner, and adds nothing to other-private, group or social scenes, existing preset text or frozen requests; see [chat context](features/chat-context.md#ordered-prompt-presets).
