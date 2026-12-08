# Miku Bot contributor instructions

This repository owns an independent Windows chat bot. Read docs/architecture.md before changing execution, storage, adapters or tool behavior. DSH and Cordis are not runtime, build or test dependencies. A future external capability service is outside the current implementation.

Use Node 24 and pnpm. Keep TypeScript strict, validate configuration, model output, HTTP and durable records at their entry points, and document non-obvious public behavior. Keep model credentials in private configuration. Never commit credentials, messages, attachments, model weights or private validation evidence.

Preserve normal chat history, memory, attachments, complete model requests/responses and accounting. New executions use the Miku engine; legacy executions are read-only. Never rewrite committed Session generations. Database schema versions only increase. Debug deletion removes owned content only and retains content-free accounting.

Persist requests before dispatch and responses before tool side effects. Validate complete tool batches, recheck authorization before effects, and stop automatic retries on unknown outcomes. Shutdown stops admission, cancels work and waits for settlement before closing SQLite. Model text must never select executable paths or run as host commands.

Keep UI text in typed locale dictionaries. Maintain Chinese and English product documentation together. Preserve notices for reused code and assets. Framework-specific historical documents are not current instructions.

Each module update includes source, configuration, relevant tests and documentation. Run the checks covering the change, commit and push main, and verify the remote SHA and CI. Never force-push over remote work. A module is not delivered until its remote commit is verified. Creating a Release is separate from an ordinary module update.

Use targeted behavior tests, controller and browser typechecks, keyless agent replay, documentation and independence checks, and a clean installation smoke for deployment changes. Do not refresh snapshots without checking the intended behavior. Report only checks actually run.

Before deleting or moving directories on Windows, verify resolved absolute paths against the explicit source/destination roots. Do not follow junctions. Preserve a verified archive before removing retired code or private test artifacts.
