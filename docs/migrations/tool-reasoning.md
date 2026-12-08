# Tool reasoning and saved audio capabilities (schema 37)

English | [中文](tool-reasoning.zh.md)

The controller now carries optional string/null `reasoning_content` from validated provider assistant responses into selection and native-call history. All controlled tools share the fix. Thinking mode remains administrator-selected. Empty and missing values stay distinct, and original call IDs and settled results survive safe continuation. Reasoning is retained in model evidence and tool checkpoints, not sent as chat text or promoted into ordinary memory material. Requests still count against their existing scene allowance; unknown effects and outcomes are never replayed.

## Mutable settings migration

Schema 36→37 saves the original live configuration under `migration.speech-capabilities.v36`. Across active and inactive presets it replaces only `attachment-safety` built-in blocks whose complete text equals the known retired no-audio default, using the current catalog template. Block identity, order, notes and administrator custom text remain intact. An actual replacement increments the settings revision once. The audit records only the number of changed blocks. Fresh configurations and already-correct templates need no settings rewrite.

Migration is transactional and runs once. A validation or write failure rolls back schema and configuration changes. Frozen dispatch settings, failed jobs, original messages, attachments, memory, requests/responses, usage and committed Session generations are not rewritten. New dispatches adopt the corrected live settings. Older records without reasoning metadata remain readable; upgrading does not revive old failed or uncertain work.

## Deployment and verification

Follow the [independent-runtime upgrade procedure](v1.0.0.md) for permanent installation directories, configuration conversion, consistent WAL-inclusive backups, isolated rehearsal and graceful shutdown. Validate the new schema and prompt changes before restoring the saved processing switches. Preserve the previous app and matching backup. After accepting new data, repair forward rather than restoring an old database over it.

Run controller/browser typechecks, controller and browser tests, keyless replay, prompt/document and independence checks, build and Windows clean-install smoke. Regression coverage includes a provider that refuses missing reasoning, lazy and direct tool rounds, multi-call batches, memory continuation, voice delivery, safe retries, restored checkpoints and exact-match migration. Real-provider validation uses an isolated database and synthetic material with an explicit request ceiling; its evidence stays outside Git. Local fixtures and internal audio delivery do not establish real QQ receipt.
