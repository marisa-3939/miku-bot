---
kind: reference
description: "Operate semantic reply decisions, proactive opportunities and sleep state."
---

# Semantic and proactive behavior

English | [中文](semantic-behavior.zh.md)

## Summary

The controller owns Laya decisions, sleep state, proactive quotas and durable opportunities. All adapters use the same Chat queue and acknowledged delivery. Final replies nominate interval and motivation labels for one automatic opportunity; explicit plans use the plan tool. Models cannot change clock, configuration or process state.

## Contents

- [Decisions](#decisions)
- [Opportunities](#opportunities)
- [Reading the room](#reading-the-room)
- [Incoming quiet waiting](#incoming-quiet-waiting)
- [Sleep](#sleep)
- [Operation](#operation)

<a id="decisions"></a>
## Decisions

Chat behavior owns five global alpha values, jitter and shared coefficients. Each scene selects a level and stores base, event and sleep thresholds. Images use `[图片]`; speech uses existing transcription.

Laya returns named message-quality and reply-intention choice distributions. Quality coefficients are −0.5, −0.4, −1, 0.5, 0.8; intention coefficients are −0.25, 0.2, 0.5, 1. All coefficients are global and editable.

Admission requires `Q + alpha*max(R,0) + jitter >= threshold + eventOffset + sleepOffset + timerOffset + airOffset`. Timer offsets apply to nominated automatic timers; attention offsets follow the scene rules below. Jitter defaults to uniform ±0.02 and is saved once. The full frozen batch is classified; subsequent arrivals belong to later batches. Evidence retains distributions, effective settings, arithmetic, tokenizer counts and model text. Approved decisions survive retries without recalculation.

When Laya fails or yields to GPU pressure, owner incoming messages reply and globally wake the bot. Other scenes lose that opportunity. Proactive triggers never bypass a missing judgment. Overview exposes the degraded state. Identity confirmation and recall remain controller operations.

Scene configuration groups program-enforced semantic admission, timers, plans, quotas and sleep responses. Prompt substitution targets remain in Variables, and character presets remain in Chat presets. Chat behavior owns global settings. Navigation aligns with the content title. Editable millisecond durations display seconds with at most two decimal places; the API and storage retain integer milliseconds. Untouched historical values retain their original precision.

<a id="opportunities"></a>
## Opportunities

Each complete final Chat reply supplies `behaviorActions.nextTimer: { interval, motivation }` inside its reply object, alongside the ordinary reply fields or the memory envelope. The controller removes these fields before delivery. Tool selection, ordinary native tool calls and background summaries supply no labels. The terminal `send_voice` tool supplies unspoken `nextTimer` beside `text`, with the same delivery-confirmed settlement. Invalid or missing labels use bounded output retries; there is no fixed-delay fallback. Only confirmation of the complete outgoing batch arms the timer, once, from that confirmation time. Failed, partially delivered, cancelled or ambiguous replies do not arm it.

Global `timerIntervals` maps `soon` (很快) to 20 minutes, `later` (一会) to 40 minutes, `long` (较长) to two hours and `very_long` (很长) to six hours; `off` (不主动) has no deadline. Models receive label explanations without these numeric mappings. Global `timerOffsets` maps `certain` (确定要主动), `likely` (70%主动), `possible` (50%主动), `unlikely` (30%主动) and `rare` (10%主动) to initial offsets −0.487, −0.181, −0.082, −0.031 and +0.104. Stronger motivation strictly lowers the threshold; even `certain` may be rejected. Names are intention levels, not per-message probability promises. Changing mappings affects subsequent reply nominations; existing nominations retain their mappings and settings revision.

Each conversation has at most one unstarted automatic timer; social threads share one per registered account. A confirmed reply replaces the previous unstarted timer, while `off` removes it. New input alone neither cancels nor postpones it. Due work reads current context and consumes its opportunity on rejection or failure without recurring. Replacements and cancellation release queued reservations atomically and cannot stop an already-started judgment. Existing approved sleeping backlog remains frozen. Overdue recovery attempts once within the configured grace period, then expires. Disabling a scene or adapter, or clearing context, retires unstarted timers; re-enabling waits for a new reply.

Owner automatic timers use the unanswered-bubble penalty below; owner plans and greetings do not share that penalty. Other-private timers default off and can be enabled normally; their plan capacity is one. Groups cannot create plans and have no mention prerequisite or inactivity restriction. Only a confirmed reply to new group input restores quota; incoming mentions, ordinary chatter and the bot's own proactive turns do not. Mention metadata and semantic event offsets remain available to Laya. Social accounts retain three plans with a maximum delay of 48 hours. Existing shared proactive ceilings apply.

The installed `plan_opportunity` [tool](tools.md) creates, lists and cancels future judgment opportunities in the current conversation. Creation commits immediately and starts its relative delay before the final reply; a failed reply does not undo it. Minutes, hours and days are supported, with a default minimum of five minutes. The tool stores no purpose or future message. Each reply batch can create one plan; repeated identical calls retain its deadline. A plan schedules a Laya judgment and does not guarantee a message. Stopping the plugin removes it from subsequent tool catalogs but leaves existing plans scheduled. Due rejection consumes the opportunity. Other scenes share two proactive turns; capacity waits and overdue restart recovery expire after 30 minutes. Unknown sends retain their reservation and are not replayed.

Queries return only unfinished plans in the current conversation, including queued and sleeping backlog entries, with default pages of 20 and a maximum of 50. Cancellation succeeds only before judgment starts and releases queued quota reservations. Querying can enable one bounded cancel-only continuation for returned cancellable IDs. Social capacity is account-wide, but cross-thread replacement results disclose only a count. Historical frozen requests retain their delivery-confirmed plan protocol; new requests cannot create plans through reply JSON.

Sleeping social decisions continue, but generation waits. Temporary night wakeups randomly release one or two approved replies. Formal morning waking drains remaining replies in order, waiting a random 15–25 seconds after each completed output. These replies are not judged again and do not consume proactive quotas. Normal LLM retries apply; exhausted or unrecoverable candidates terminate. A social provider registers account scope through SocialAdapter and supplies route authorization and acknowledged sending; no live social platform is included.

Timer proactive replies append a durable system message to the conversation before freezing its window: “接下来是一次主动发言机会，根据现在上下文引出话题或随便说点”. Timer-origin sleep backlog replies use the same message. Its projection remains unchanged as later records append and leaves the model window through the normal retention and summary refresh. It is not re-appended to the request tail. Frozen requests using the former active-tail notice retain their recorded text. The prompt catalog and request evidence expose the notice; provider cache hits still depend on the complete request prefix.

Social output may set `behaviorActions.socialAction` to `post` or `reply` alongside `nextTimer`. Posting is restricted to the provider-registered account; replying retains the admitted thread. Omission preserves the current reply route. Automatic timer labels do not create or cancel tool-created plans.

<a id="reading-the-room"></a>
## Reading the room

Owner automatic timers add `unansweredPenalty * n²` to their score threshold, where `n` counts confirmed timer bubbles since the latest owner receipt. The default coefficient is 0.15, giving offsets 0/0.15/0.60/1.35/2.40/3.75 for zero through five bubbles. The current admitted batch finishes completely; its confirmed bubbles affect the next automatic opportunity. Plans, greetings and ordinary replies do not accumulate this penalty. A new owner message or poke resets it before classification, even if Laya rejects the input. Old-generation acknowledgments cannot restore a reset count.

Each group account has independent heat `H` and fatigue load `F` within its conversation, including debug isolation. Heat decays with a ten-minute half-life and caps at four; fatigue decays with a thirty-minute half-life. Its additive threshold offset is `min(1.2, 0.18 * max(F - 6, 0)) - 0.06 * H`. State decays across restarts. All coefficients and half-lives are editable under Scene configuration → Group → Reading the room. Automatic group timers retain their existing shared quota and do not use a participant offset.

One settled incoming batch credits each participant at most once. A bot-directed mention, verified quote or poke adds 0.5 heat and one fatigue load. Complete confirmed delivery adds one heat; an ordinary successful exchange also adds its one fatigue load. Thus directed success / directed without success / ordinary success / ordinary without success add heat 1.5/0.5/1/0 and load 1/1/1/0. Retry and quiet rejudgment do not duplicate credits. Failed or ambiguous delivery never receives the success credit.

Group participants receive separate Laya judgments using their own offsets and the other messages as context. Only accepted participants become reply targets, combined into one generated reply. Their current interaction affects subsequent judgments. Metadata, rather than names or message claims, establishes directed interaction.

<a id="incoming-quiet-waiting"></a>
## Incoming quiet waiting

Every Laya response contains integer `quietMs` in 0–5000 milliseconds, calculated from the expected value of six quiet-duration choices. Non-social incoming batches wait after judgment for `min(5000, max(defaultQuietMs, quietMs))`. Defaults are 1500/2000/3000 milliseconds for owner-private, other-private and group conversations. Group batches use the latest participant judgment deadline. The scene editor displays seconds; API values remain integer milliseconds.

New input during judgment or quiet waiting supersedes that revision, merges queued messages and restarts judgment and waiting. One conversation has one judgment owner. The random draw stays fixed per participant within a batch. Media preparation completes before judgment; its duration and model inference time are outside the five-second quiet limit. Continuous input can extend total waiting beyond five seconds. Recalls revise unstarted input; clearing or disabling cancels it. A persisted quiet deadline resumes without another judgment if its input is unchanged.

After quiet ends, the controller commits attention and wake effects and completes asynchronous reply prerequisites. New input or recalls during preparation revise the original batch using the same participant draws, with a fresh judgment and quiet deadline. Once preparation completes and input is stable, the controller freezes accepted source IDs and the context cutoff and admits one reply model operation. Input after that freeze belongs to another batch. Preparation and model waiting support restart recovery. `coalesceMs` applies only to social input; proactive timers, plans and greetings do not use quiet waiting. Malformed or missing `quietMs` is a judgment failure. Owner input retains fail-open admission with its default quiet delay; other scenes skip and expose degradation.

Schema 26 migrates current settings, removes owner-private `limit`, and reconstructs owner counts only from acknowledged timer bubbles after the latest owner input. Historical frozen requests and decision bodies remain unchanged. Services → Decisions exposes per-participant arithmetic, revisions, quiet deadlines and selected targets on demand. Group attention starts at zero; its initial coefficients require later real-group calibration.

<a id="sleep"></a>
## Sleep

Between midnight and 06:00, 30 minutes without successful exchange permits sleep. Global wake lasts 20 minutes, renewed by successful exchange. Other-private wake lasts ten minutes in that conversation only. Owner input and plans, and incoming group messages, may globally wake the bot. A sleeping group timer can send once without waking globally; other-private plans and enabled timers similarly answer once and return to sleep without a local waking window. Social activity never wakes the bot.

One piecewise-density draw selects the morning: 06:30/.01, 07:30/.08, 08:30/1, 10:00/.75, 12:00/0. The result survives restart and temporary awakening. Global wake crossing 06:00 becomes permanent for that day. Formal waking attempts one greeting in the most recently active available owner conversation. System wake facts appear in conversation history and model context without disclosing another conversation, and roll out with the normal window.

<a id="operation"></a>
## Operation

Laya 0.4.16 uses pinned multilingual revision `7b928d828b7b0e022f929d9bd2e44165aa270148` on CUDA. Its loopback API requires a token. Status does not load weights. The service reuses the ASR worker lifecycle and pressure monitor, unloads after 300 idle seconds and rejects pressure-bound requests. Model scores require domain evaluation; hardware execution alone does not establish semantic quality.

Update the current stopped test installation directly, preserving data and desired service states. Provision with the configured CUDA Python and `services/laya/provision.py --runtime <runtime-directory>`, then build the console and native controller in place and restart the same instance. Schema 16 adds decision and opportunity tables; schema 17 converts each selected tendency to direct `bias` and `prompt` fields and retains the original settings in migration metadata; existing history is retained. QQ status follows global sleep, and reconnect resynchronizes the desired state.

Schema 20 preserves probability settings under `migration.behavior.probability` and installs score settings. Scene thresholds default to 0.10/0.20/0.30/0.40, in owner/other/group/social order. Owner/group pokes subtract 0.03; group mentions subtract 0.08. Social quotes add 0.03; replies to other posts add 0.08. Sleep adds 0.15/0.40/0.30/0. Timer, plan and greeting use ordinary thresholds and shared trigger explanations. Five alpha values are calibrated on normal owner input; sample rates are not per-message probabilities.

Owner private chats can force global waking on the third distinct message in an inclusive rolling 40-second window. Configure enablement, seconds and message count under Scene configuration → Owner private → Sleep responses. Counts use controller receipt times before media preparation, survive restart within the same sleep cycle, and exclude duplicate or recalled messages, pokes and system events. Waking clears the count and follows the normal before/after-06:00 rules; it does not guarantee a reply or repeat a frozen Laya decision.

Schema 24 retains fixed-timer settings under `migration.behavior.fixed-timers`, removes retired scene timing fields and cancels unstarted fixed timers. Frozen replies without `timerProtocol: 1` retain their original protocol and never restart the old recurring schedule. New nominations retain source dispatch, context epoch, mapping revision, interval and offset; complete-batch confirmation records the deadline or a disabled/off/quota outcome. Services → Reply timer labels and the paged `/api/services/timer-choices` endpoint expose those outcomes, including nominations that created no opportunity. Existing request/response Session events retain exact protocol text and final labels; no released Session format changes.

Use the configured CUDA Python to run `services/laya/timer_calibrate.py --config <laya.json> --database <controller.sqlite> --output <private-report.json>`. `--extend` evaluates remaining disjoint history without refitting; `--constructed` adds topic-disjoint cases and fits only calibration records before a fresh holdout. Every judgment is reused across five offsets, using the analytic uniform-jitter pass rate. Reports contain private dialogue and stay local. Isolated provider validation and user-triggered QQ reception are reported separately from keyless regression tests.

## Dev Note

Reuse BehaviorRuntime, ManagedServices, the functional prompt catalog and Chat delivery hooks for future behavior. Do not introduce independent random reply gates, timers or sleep state in adapters.

AirReading owns response generations and interaction credits; IncomingTurns owns revisable judgment and quiet deadlines. BehaviorRuntime owns Laya scores, sleep effects and proactive scheduling. Delivery confirmation alone commits success credits.

The initial timer-offset experiment uses 78 disjoint historical fragments and 60 constructed fragments: 80 calibration records, 38 historical holdout records and 20 fresh constructed holdout records. Calibration rates are approximately 95/70/50/30/10%; constructed holdout rates are 100/84/61/49/24%, and historical holdout rates are 100/82/65/43/19%. Several exceed the intended ±10-point range. These remain experimental defaults, not achieved product-level rates. Replay clocks normalize owner-private context to awake daytime; group and sleep behavior require their separate scenario tests.
