# Persona recovery validation, 2026-11-05

[中文](persona-recovery-results.zh.md) · [Behavior](persona-memory.md)

This branch's schema-33 validation spent **20 of a fixed 24-call allowance** in isolated SQLite databases with existing configured models and credentials. The prior 16-call experiment was unchanged. No platform adapter ran and no platform message was sent. The production dispatcher, runner, counted inference, API channel routing and ChatGenerator were used without extra JSON mode, model repair, or hidden retries.

| Sample | First-attempt valid / total |
| --- | --- |
| Old prompts, four paired cases | 4 / 4 |
| New prompts, paired structural cases | 4 / 4 |
| New prompts, recovery-chain structural operations | 6 / 6 |
| New prompts, invalidation/restart guidance updates | 2 / 2 |
| Chat responses carrying nonempty subjective guidance | 4 / 4 |

New structured output validity was **12/12**; all 20 calls completed. Both paired prompt versions passed their small samples, so these results do not quantify an improvement over the old prompts. Four calls remain unused, not resettable by changing output directories.

A locally injected invalid JSON response first retired each isolated namespace's old queue. Fresh group and debug-private records then completed short summary, integration, guidance and actual Chat generation. Four retained Chat requests carried their expected guidance revisions with nonempty subjective text and completed responses. A process-local logical-clock advance plus an explicit fixture withdrawal tested invalidation; a new PersonaRuntime plus a separate fixture withdrawal tested restart refresh. These fixture changes were not observed production events. Real elapsed multi-day behavior, real QQ delivery and long-term stability were not established.

Private ledgers, databases, prompts, responses and account-bearing evidence stay outside version control. Portable regressions additionally cover the schema echo, self-account mapping, generation fences, namespace isolation, compaction failure, cancellation and schema-32 upgrade. Formal deployment and subsequent natural-traffic observation are reported separately.
