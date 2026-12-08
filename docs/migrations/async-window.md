# Schema 30: asynchronous window refresh and Laya residency

English | [中文](async-window.zh.md)

Back up the controller database and private service configuration before installing the new build. Stop admission and let the normal controller shutdown settle work before replacing the application. Use Node 24 and install Laya's updated requirements into its configured Python environment; the new dependency is RAM telemetry through `psutil`.

Schema 29 upgrades once to 30. The migration adds durable refresh groups, children and generation-owned summary snapshots without rewriting messages, calls, accounting or Session generations. Existing active windows are pinned on their next new Chat turn. Historical frozen requests keep their reader and evidence; unknown or incompatible executions are not automatically replayed. Do not lower `user_version` to run an old build. A rollback requires a verified matching application/database backup.

With default window settings, the first dispatched request above 256 counted entries publishes one group. Up to five global analysis slots run beside the separate Chat lane; ordinary analysis remains single-concurrency. The next new Chat turn after group completion/freezing retains the latest 128 counted entries through its own cutoff. Exhausted groups preserve completed results and frozen source material. Capacity and exceptional arrival gaps remain visible in Overview; group retry never rewrites an already applied generation.

Laya accepts existing configuration and ignores the retired `lifecycleFile`. New defaults match TTS: 20-second pressure wait, 300-second GPU idle suspension, 3 GiB RAM cache budget, 90% RAM pressure and 4 GiB minimum available memory. See the [service reference](../../services/laya/README.md) for all limits and cancellation settlement. Health polling must show the process, residency and cache separately; a RAM-resident model has `loaded:false` because judgment still requires CUDA restoration.

After installation, verify schema 30, service health, request accounting, group transitions and shutdown. Run clean installation smoke and the isolated CUDA acceptance separately. Real-provider cache-hit measurements and real QQ delivery require their own evidence; shared prefix equality alone is not a measured cache hit rate.
