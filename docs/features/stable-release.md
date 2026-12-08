# Stable source and ZIP releases

[中文](stable-release.zh.md)

The development repository owns ongoing work and its private history. Each stable publication starts from a reviewed source commit and an explicitly reviewed release-tooling commit. The export creates an independent source history, uses the release version, retains licenses and current bilingual product documentation, and records the source mapping in a private file outside the exported tree.

## Prepare a candidate

Use Node 24 and the pnpm version in package.json. Run the development checks before export. Select absolute, new output directories outside the development repository. Keep the audit workspace private and keep original Session fixtures byte-identical.

```powershell
pnpm run export:stable C:/Miku/release/source --source-ref <reviewed-source-commit> --tooling-ref <reviewed-tooling-commit>
```

Review the export inventory, content-free privacy findings and synthetic replay coverage. Confirm any personal author identity before using it in a public commit. Exported samples have their own immutable hash inventory. The development repository continues checking its original Session generations.

In a clean clone of the exported commit, install with `pnpm install --frozen-lockfile`, then run `pnpm run typecheck`, `pnpm run lint`, `pnpm test`, `pnpm run test:console`, `pnpm run test:replay`, `pnpm run check` and the Python service checks used in CI. Run the public-content scanner and adjudicate every finding before publishing. Store the report and content-bound approvals outside the source tree.

```powershell
pnpm run scan:public C:/Miku/release/source C:/Miku/private-audit/source-scan.json C:/Miku/private-audit/approvals.json
```

Omit the final argument for the first inspection. Findings include encoded attachments and unknown binary content for explicit review. A separate pinned Gitleaks scan provides credential and decoded/archive inspection.

## Build the download

```powershell
pnpm run build
pnpm run package:release C:/Miku/release/miku-bot-1.2.0-win-x64.zip
pnpm run test:install C:/Miku/release/miku-bot-1.2.0-win-x64.zip
```

The ZIP is built from a clean tracked working tree at the stable repository commit. Packaging requires the manifest commit and version to match that source. Its inventory must match the build manifest and approved delivery paths. Packaging rejects extra files, unsafe archive names and linked delivery files. A SHA-256 file accompanies the ZIP. Changes to the source commit or archive require repeating the corresponding checks.

## Install the ZIP on Windows

Install Node 24 and the pinned pnpm version. Extract the ZIP into a new `C:/Miku/runtime/app` directory, then install production dependencies there.

```powershell
pnpm --dir C:/Miku/runtime/app install --prod --frozen-lockfile
```

Set `MIKU_GATEWAY_KEY` privately in the local shell. Generate configuration using the helper inside the downloaded application.

```powershell
node C:/Miku/runtime/app/configure.mjs C:/Miku/runtime https://your-provider.example/v1
$env:MIKU_CONFIG_FILE = 'C:/Miku/runtime/config/controller.json'
node C:/Miku/runtime/app/main.mjs
```

The configuration helper requires a new configuration and credential file. Keep the generated configuration, credentials and database in the local runtime directory. Optional Python services and model resources require their documented setup.

## Publication gate

Keep a private audit report with the exact source and tooling commits, tool versions, inspected refs and hosting objects, adjudication, coverage gaps, stable commit, tag and ZIP hash. Release requires zero confirmed sensitive data, zero unresolved findings or unchecked public objects, a successful clean-source build and successful final-ZIP installation with a simulated provider. Hosting logs, comments and attachments are part of the review whenever they will become visible.

The export command prepares an independent source repository using the validated stable version from package.json. For a later update, apply the reviewed exported tree as a new commit in a clean stable-repository clone and repeat every gate. Publish stable updates as descendants of the stable repository's own history. Preserve the development-to-stable mapping privately, and repeat review for each update. Local validation establishes installation and simulated behavior. Real provider and QQ delivery acceptance require their own evidence.
