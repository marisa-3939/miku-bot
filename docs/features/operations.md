# Operations

`start-controller.cmd` accepts `MIKU_NODE`, `MIKU_CONFIG_FILE` and `MIKU_ENTRY`. An optional, Git-ignored `.miku-local.cmd` beside it can set these administrator-owned paths for double-click startup; never put credentials in that file. The source checkout has no required machine-specific installation path.

[中文](operations.zh.md)

## Startup

Use Windows and Node 24. Follow the [source installation](../../README.md) for a new runtime and [migration](../migrations/v1.0.0.md) for an existing installation. Set `MIKU_NODE`, `MIKU_CONFIG_FILE` and `MIKU_ENTRY` when using `启动Bot.cmd`; legacy `EVOLVE_*` launcher overrides remain accepted. `--check` validates files and Node version without starting chat or proving provider availability. No path is selected by model text.

## Configuration and services

Keep private configuration and credentials outside Git. `application.agent` contains independent execution limits. `application.services` explicitly configures optional NapCat, vectors, ASR, synthesis, behavior and image-feature processes. Their executables, arguments, model assets and token files remain administrator-owned. The default source installation enables none of these services. [QQ](qq-adapter.md), [memory](event-memory.md) and [stickers](sticker-cache.md) describe their behavior.

## Backup and recovery

Use SQLite backup facilities, not an isolated copy of a live database file; committed data can reside in WAL. Keep application, configuration and database versions together. Normal history, attachments and complete provider evidence have no expiry. Private test reports must remain outside the repository.

Shutdown from the dashboard or Ctrl+C stops admission and drains owned work and services. Confirm process exit before replacing data. Duplicate startup returns `CONTROLLER_ALREADY_RUNNING` before opening the database; use the existing dashboard or stop its controller before restarting. Unknown request/tool/delivery outcomes remain stopped for inspection. After an upgrade accepts new traffic, restoring an older database would discard data and is not an automatic rollback option.

Inspect dashboard service state and bounded logs, model channel availability, disk space and individual request records. A responsive dashboard alone does not establish successful inference or QQ delivery.
