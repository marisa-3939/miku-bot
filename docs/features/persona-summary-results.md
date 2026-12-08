# Summary-only persona format and cost

[中文](persona-summary-results.zh.md) · [Design and operation](persona-memory.md)

The baseline is solely the last successful persona integration at 15:35 Japan time on 2026-11-05. Provider usage recorded 315,780 input tokens, 220,800 cached and 94,980 uncached. The request encoded 1,087,734 bytes; submissions accounted for 616,016 content bytes and the full-state tail for 285,572. The 187 insufficient-balance failures are excluded.

An offline format comparison used the public DeepSeek-V4.1-Flash-1017 tokenizer and the same stored 64/128 source segments. Short summaries sampled approximately 100 Chinese characters per direction, while existing analysis kept its natural-language fields. Window content fell from 63,530 to 5,006 tokens for 64 segments, and 200,712 to 18,512 for 128. Serialized window messages fell from 709,190 to 73,949 bytes. Production starts with an administrator seed and an empty window; these figures describe an offline layout comparison.

The baseline input alone is approximately USD 0.0298188 at Flash weekday peak prices. The 128-segment offline sample plus the original 2,551-token prefix and full 3,072-token consolidation allowance totals roughly 24,135 tokens before role and protocol overhead. At 24,000 entirely uncached input tokens, the same-model peak input estimate is USD 0.0072. Actual requests report input, cache hit/miss, output and reasoning separately; reasoning is already included in output accounting. Prices follow the [official pricing page](https://api-docs.deepseek.com/quick_start/pricing/). Actual usage determines cache results.

The new validation ledger permits at most three total calls and USD 0.05 reserved at all-miss peak rates, including failures. It performs no warm-up or repair requests. An administrator agent authors the initial long memory from 129 accepted formal summaries with source-restricted sections. Seed migration invokes no model. Raw records, full requests, databases and seed text remain private.

The 2026-11-05 validation dispatched one model request, with no warm-up, repair, retry or platform message. It used the production inference path and the formal database's administrator seed. The persisted request contained three system protocol messages and one authorized long-memory message: no new window summaries, raw messages, images, full submission JSON or full state table. Guidance was published with nonempty subjective direction; the source window remained empty.

| Actual usage | Tokens | Weekday peak estimate USD | This off-peak request estimate USD |
|---|---:|---:|---:|
| Total input | 1329 | 0.0003987 | 0.00019935 |
| Cached input | 0 | 0 | 0 |
| Uncached input | 1329 | 0.0003987 | 0.00019935 |
| Output (including 188 reasoning tokens) | 384 | 0.0004608 | 0.0002304 |
| Total | — | 0.0008595 | 0.00042975 |

Total input already includes both cache rows; their costs must not be added twice. This first cold seed request cannot establish long-term cache hit rates or support a direct quality/full-running-cost comparison with the 315,780-token populated legacy window. The persistent task budget used one of three permitted calls; the remaining calls were unused.

Activation followed a consistent stopped-runtime backup and a copy rehearsal. Schema 34 migration verified protected records across 73 historical tables, preserving 8,818 messages and 1,698 previous calls. The formal persona advanced from revision 70 to 71 with one 404-token administrator long block mapping 129 accepted summaries, no middle blocks and an empty source window. Earlier generations, requests and evidence remain retained; migration itself made no model calls. QQ adapter and NapCat stay disabled. The controller, dashboard and remaining enabled local services were healthy; startup verification found only the one additional call above.

All 64 focused keyless checks passed, covering both asynchronous orders, 129-source rollover, fifth-middle consolidation, lineage, permissions, recovery and pre-dispatch limits. Controller/browser typechecks, prompt/document checks and verification of 608 historical generations passed. Final purpose-specific limits run after reasoning and stream fields are complete, before accounting or dispatch; rejection spends no model call. Chat short summaries are exempt from persona-specific limits. These checks do not establish live QQ acceptance or multi-day stability.
