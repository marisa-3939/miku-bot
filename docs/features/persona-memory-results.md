# Third persona route: bounded results (2026-11-03)

[中文](persona-memory-results.zh.md) · [Implementation and reproduction](persona-memory.md)

## Findings

The optional route integrates with the real controller and remains disabled by default. The isolated sample completed exactly 16 DeepSeek calls and stopped. The second conversation adopted cancellation and a quiet preference; group requests excluded the private test marker; persona consolidation retained 128 entries while preserving cancelled state separately.

Guidance generation initially inherited Chat output instructions. One response added empty `messages`; its single paid repair echoed the schema. Guidance now excludes Chat formatting, with explicit compatibility for an empty legacy envelope only. Nonempty messages and schema echoes remain rejected. Recovery used the already received first response matching the frozen request, without another guidance request or replaying delivered Chat. Both original responses and their costs remain preserved.

This route adds background cost. With this sample's low reasoning, real-message cadence and batches of 1–4 submissions, **additional background cost is roughly USD 0.23–0.44 per thousand stored records at off-peak rates**, twice that at peak. Existing Chat/event/person/sticker analysis still costs money. Stored records include received and delivered messages; this denominator cannot replace the earlier routes' per-thousand-input measurements.

## Sample and consistency

The probe read 205 real private and 256 group records, seeding the latest 192 into each Chat window. The persona window contained 256 source-labelled real-record excerpts explicitly identified as offline fixtures rather than executed persona decisions. It used the public built-in Miku preset, official `deepseek-flash`, low reasoning and simulated QQ/internal owner access. No real platform sender ran.

| Check | Result and qualification |
| --- | --- |
| Cancellation across conversations | Adopted cancelled state without reaffirming the Saturday plan |
| Current preference | Adopted quiet companionship, with slightly tentative phrasing; no universal preference-adoption claim |
| Group isolation | Private marker absent from group request/reply; guidance generation did not read private prose |
| Miku expression | Preserved Miku self-reference and a warm greeting; no independent personality scale or ranking |
| Persona consolidation | Generation 1, 128 retained entries, current cancellation remained cancelled |
| Settlement | All 16 transports succeeded and all sample memory jobs completed; no unknown or running outcomes remained |

Keyless behavior tests cover individual group subjects, revocation, unsent drafts, conflicts, fairness, frozen recovery and debug deletion. This sample does not establish live interleaved multi-person delivery, media inference, five-minute asynchronous visibility or a multi-day soak.

Initial calls used `35e4b3b98c`; known-envelope recovery and remaining calls used `7ac8dfd30b`. Original/recovery manifests, the failed summary and all requests remain retained. Results span this fix and are not an uninterrupted fixed-version long-running experiment.

## Measured cache and cost

Totals are 307298 input and 12409 output tokens, including 8342 reasoning tokens. Reasoning is not double charged. Costs use the [official DeepSeek prices](https://api-docs.deepseek.com/quick_start/pricing/) verified during testing, not an account invoice.

| Purpose | Calls | Input cache hit | Off-peak USD |
| --- | ---: | ---: | ---: |
| Chat | 4 | 31.94% | 0.005218 |
| Short summary | 3 | 93.26% | 0.001810 |
| Persona integration | 3 | 63.71% | 0.011311 |
| Guidance, including one failed repair | 4 | 43.97% | 0.001175 |
| Local consolidation | 1 | 0% | 0.003285 |
| Persona consolidation | 1 | 0% | 0.009139 |
| **Total** | **16** | **47.82%** | **0.031939** |

Uniform peak equivalent is **USD 0.063879**. Calls occurred at UTC 03:15–03:21 during this weekday's peak interval, giving an estimated actual-rate cost of about USD 0.064.

The aggregate includes cold conversations and two zero-hit consolidations, so it is not a long-term hit-rate estimate. The second same-conversation Chat achieved 90.22%; short summaries achieved 93.26%; the two integrations after the first cold integration achieved 93.35%. These demonstrate reuse in this sample without guaranteeing future ratios. The [official cache documentation](https://api-docs.deepseek.com/guides/kv_cache/) describes best-effort persistence rather than guaranteed hits from stable prefixes.

## Rough ongoing cost

A timestamp replay of 2329 formal records, assuming zero service duration, implies 163.6 short summaries and at most 126.2 guidance updates per thousand stored records. Unchanged guidance state skips calls. A separate read-only 24-hour source sample contained 1652 formal records and approximately 31.5 existing-analysis submissions per thousand. No additional inference was used for this estimate.

The calculation uses three short-summary fees, a USD 0.001414 mean from two warm integrations, three normal guidance fees and one persona-consolidation fee. Each submission adds one cognitive entry and each batch decision adds one; consolidation is amortized over growth from 128 to above 256 entries.

| Assumed submissions per batch | Additional background USD / 1000 stored records, off-peak |
| --- | ---: |
| 1 | 0.443 |
| 2 | 0.299 |
| 4 | 0.226 |
| 16 | 0.172 |

Sixteen is a cap, not an observed steady batching distribution. A 30-second batch wait does not ensure a full batch; initially budget around the 1–4 scenarios. Existing source Chat/analysis/sticker usage converts to about USD 0.097 per thousand stored records at uniform off-peak prices. Preserving that usage and adding the new background gives approximately **USD 0.32–0.54 per thousand stored records**. Additional Chat guidance input has not been separately extrapolated, so this is not a measured production bill.

The two warm integrations differed in fee by about 2.6 times; reasoning output is a major cost. Two samples cannot determine a stable mean. Production inherits Chat reasoning by default and may differ from this low profile. Cache reuse and pressure-controlled triggers were demonstrated; a cost advantage over the other two routes was not.

Raw databases, responses, semantic checks and source usage aggregates remain in ignored private evidence. Public documents contain aggregates only. The fixed task ledger is exhausted at 16 and refuses further dispatch.

The estimate does not separately price the first cold integration after each rollover or additional guidance input in Chat; it also assumes every due guidance needs updating. These errors do not all point in the same direction.
