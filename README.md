# Miku Bot

[Stable releases and Windows ZIP downloads](https://github.com/marisa-3939/miku-bot/releases).

[中文](README.zh.md)

Miku Bot is an independent Windows chat application with a React dashboard, internal and QQ conversations, controlled tools, event and person memory, proactive conversation, stickers and optional speech services. The agent runs inside the controller. No DSH, Cordis, Docker or external agent installation is required.

## Install from source

Install Node 24 and pnpm 11.28.5. Clone this repository, then run:

```powershell
pnpm install --frozen-lockfile
pnpm run build
pnpm run stage C:/Miku/runtime/app
pnpm --dir C:/Miku/runtime/app install --prod --frozen-lockfile
```

Create `C:/Miku/runtime` before staging; the app directory must not already exist. Set `MIKU_GATEWAY_KEY` privately in your shell, then create the configuration:

```powershell
pnpm run configure C:/Miku/runtime https://your-provider.example/v1
$env:MIKU_CONFIG_FILE = 'C:/Miku/runtime/config/controller.json'
node C:/Miku/runtime/app/main.mjs
```

Open the printed dashboard URL, configure the model channel, refresh its directory, select the Chat model and enable replies. Optional QQ and Python services require separate configuration and model resources. The repository does not contain credentials, model weights or personal chat data. [Operations](docs/features/operations.md) covers startup and recovery; [migration](docs/migrations/v1.0.0.md) covers existing installations.

## Development

Run `pnpm run typecheck`, `pnpm run lint`, `pnpm test`, `pnpm run test:console`, `pnpm run check` and `pnpm run build`. Agent tests include keyless recorded responses; real provider and QQ acceptance are separate. Production is supported on Windows; Linux CI validates portable logic.

See [architecture](docs/architecture.md), [chat context](docs/features/chat-context.md), [layer monitor](docs/features/layer-monitor.md), [tools](docs/features/tools.md), [memory](docs/features/event-memory.md), [adapters](docs/features/adapters.md) and [contributing](CONTRIBUTING.md). Unknown network/tool/delivery outcomes stop automatic replay. Normal history and model evidence have no automatic expiry, so storage requirements grow over time.

## Versions and attribution

The product version is owned by `package.json`; SQLite versions and build fingerprints are independent. v1.0.0 is the first formal Miku Bot release. During local testing, not every module update was uploaded to GitHub. From this baseline onward, each completed module change includes tests and documentation and must be committed and pushed to main. See [changes](CHANGELOG.md).

Selected UI and utility code derives from DeepSeek Harness under MIT. It is maintained locally without framework dependencies; see [third-party notices](THIRD_PARTY_NOTICES.md). A future external DSH capability service is not implemented in this release.

[Stable source and ZIP releases](docs/features/stable-release.md).

Configure application-delivered command features under [Plugins](docs/features/plugins.md), including [story mode](docs/features/story-mode.md) with a frozen context and private diary.
