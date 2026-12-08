# Contributing

After installing dependencies, run `git config core.hooksPath .githooks` to enable staged-whitespace and pre-push documentation/independence checks. Use Node 24 for the shell that runs Git hooks. Python protocol checks use `services/test-requirements.txt`; they do not require model weights or a GPU.

Read [AGENTS.md](AGENTS.md) and [architecture](docs/architecture.md). Use Node 24 and pnpm. Keep changes within the independent Bot, preserve historical data and never add DSH/Cordis runtime or build dependencies.

Each module change includes its tests, configuration and English/Chinese documentation. Run relevant checks before committing. After validation, commit and push main directly, verify the remote SHA and inspect CI. Remote changes must be integrated normally; never force-push over someone else's work. Failed checks or unpushed work are not a completed delivery. Each module needs a commit, not necessarily a Release.

Persist full model requests before dispatch and responses before tool side effects. Preserve complete-batch validation, execution budgets, access checks, unknown-outcome stops and shutdown settlement. Test the changed behavior, including failure recovery; do not merely replace expected output to make a test pass.

Keep credentials, runtime databases, recordings, private request logs and model files outside Git. Preserve attribution for reused sources. Product semver, SQLite schema and content fingerprints are separate. Record visible breaking changes in migration documentation immediately.
