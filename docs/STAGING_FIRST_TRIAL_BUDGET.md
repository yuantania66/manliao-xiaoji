# First staging WeChat trial budget

The current staging limits are CNY 20 and 200 cumulative model calls. Earlier consumption remains on the same ledger.

## Authorized limits and dispatch control

The first trial used a cumulative CNY 20 maximum and 29 model requests. The user increased the cumulative request maximum to 100 on 2026-11-12. On 2026-12-07 the user authorized 100 additional calls after the first 100 were settled. The CNY 20 total remains in effect. CNY 5 is an observation target, not a guaranteed estimate. All auxiliary calls, safety checks, greetings, regeneration and retries share the same limit. No automatic reset, top-up or safety bypass is permitted.

`STAGING_MODEL_BUDGET_MODE=first-trial-20cny-29-v1` is required in staging. Sending additionally requires `STAGING_MODEL_BUDGET_TRIAL_ENABLED=1`. The current approved persistent owner-only deployment keeps this flag at `1`; owner authentication and every budget check remain required. This refresh does not itself send any real model or WeChat request. Production without the staging guard keeps its existing behavior.

## Verified per-request bound

Official Beijing Qwen3.7-Max prices were rechecked **2026-12-07 13:46:45 UTC**: CNY 12 per million input tokens and CNY 36 per million output tokens. The official model page still specifies a 1,000,000-token context, 991,808 maximum non-thinking input tokens and 131,072 maximum output tokens. Our smaller configured output limit remains 4,096; the compatible API documents at most 10 additional output tokens. Reserve **991,808 × CNY 12/million + (4,096 + 10) × CNY 36/million = CNY 12.049512 per request**. This reservation is not actual spend. Trusted usage settles the charge and releases the difference. Unknown models, endpoints, nontext input or expired price evidence refuse dispatch. The latest internal re-verification deadline is **2026-12-14 13:46:45 UTC**, not a supplier price guarantee. Before that deadline, verify the official sources again; after it, dispatch stops until a reviewed refresh is installed.

The official compatible API page now recommends workspace-specific domains and explicitly says existing domains remain usable. This candidate retains the verified Beijing endpoint `https://dashscope.aliyuncs.com/compatible-mode/v1`; it does not migrate domains or credentials. Explicit cache creation, search tools and multimodal inputs are not enabled by the guarded request path, and no free allowance or caching discount is assumed in the bound.

Sources:
- https://help.aliyun.com/zh/model-studio/model-pricing
- https://help.aliyun.com/zh/model-studio/qwen3-7-max
- https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions

## One durable ledger and serial queue

The fixed ledger is `/var/www/manliaoxiaoji-staging/shared/first-wechat-trial-budget/ledger.json`, separate from release directories, with budget ID `staging-first-wechat-trial-20261029`. Only an explicit first initialization creates it; runtime never creates or resets it. Deployment preserves existing records. Missing, corrupt or locked state refuses sending.

Integer micro-CNY accounting includes actual settled charges and full unresolved reservations. Reservations also count toward the cumulative 200-request ceiling, even if later transport fails. An atomic directory lock protects durable ledger writes; a separate cross-process flight lock serializes reservation, transport and settlement. Waiting is bounded to 60 seconds and never takes over an abandoned lock. The provider timeout starts after queue admission. An unfinished reservation on recovery, unknown result, insufficient budget or exhausted count stops the trial persistently. Restarts cannot renew funds or request count. File-operation uncertainty fails closed; stale locks require operator review.

## Scope and verification

The original bounded trial scenario was one authorized test identity without prior chat history, one session, one fictional user message and reply, server save, and reopening within 30 minutes. Its conservative source bound was 29 calls, including possible greeting recovery and background extraction/summary. It may stop earlier on budget, count or unknown outcome. This is not a promise that every failure path completes.

Local tests use disposable files, child processes and synthetic transport. They exercise allowed settlement, serial concurrency, request and currency limits, restart, timeout, failed HTTP, missing/invalid usage, response model mismatch, settlement failure, trial-disabled state and auxiliary-call denial. Temporary model fixtures alter only the fixed ledger path; they never run against a server ledger. Passing these tests or health checks does not prove a real WeChat trial, response quality, or account isolation. No paid smoke request is part of deployment.

## Authorized seven-day refresh

This 2026-11-10 refresh starts from the exact deployed persistent owner-only source `abc65b93d365` (build `0u0gOXB5mzAxXs402OfHj`, source commit `898fc8a`). The user authorized seven days of price evidence validity plus a staging-only deployment and short restart. Official sources were reverified at 2026-11-10 10:39:26 UTC; the finite cutoff is 2026-11-17 10:39:26 UTC. This is an internal re-verification deadline, not a supplier price guarantee, and it never renews itself.

Only the evidence date/cutoff, regression assertions and relevant documentation change. Both approved model IDs, current Beijing endpoint, nonthinking mode, output limit, fee rates, cumulative CNY20 / 29 request caps and original ledger remain unchanged. No reset, top-up, endpoint migration, automatic paid verification or price-evidence architecture change is authorized. The last read-only ledger snapshot at 2026-11-10 10:29 UTC showed 8 settled requests, CNY0.217092 and no pending reservation/lock; deployment must read fresh state and never force that historical count.

Persistent owner-only access replaces old fixed-IP / 30-minute windows; see `STAGING_OWNER_ACCESS.md`. If price evidence expires or accounting refuses a request, AI dispatch stops while ordinary authorized data access remains available. New deployment must preserve the current owner gate, media isolation, Nginx exposure, user data and historical recovery artifacts; bind the new frozen release to a verified restart guard. A current-release source edit in place is forbidden. At least 192 MiB disk safety headroom must remain. No cleanup, reduced headroom, production change, real model call or real WeChat exchange is part of this refresh.

## 2026-12-07 owner test re-verification

The user authorized restoration under the existing cumulative CNY 20 and 100 model request limits. The current staging baseline is commit `0b3126f`, build `KdRv3EnroO38eXTLlOflt`. Preserve the same ledger and its existing reservations. The observed ledger had 92 settled requests and no outstanding reservation.

Official Beijing rates and limits were rechecked at 13:46:45 UTC on 2026-12-07. Both approved model IDs, rates, the conservative CNY 12.049512 reservation, the fixed endpoint and all existing accounting checks remain in effect. The internal cutoff is 13:46:45 UTC on 2026-12-14. The scoped deployment uses staging, with the existing isolated database and owner gate.

## 2026-12-07 additional 100 calls

The 100-call run ended at 100 settled reservations and CNY 1.971895 in settled charges. The approved cumulative ceiling is now 200 calls, with CNY 20 total and the same ledger. The operator migration preserves every existing reservation and its charge. It clears the request-count halt only after verifying the authorized snapshot and confirming that no reservation is pending. The new runtime admits another 100 calls subject to the existing spending and dispatch protections. No model call is needed to verify the migration.

The supervised staging candidate uses the same signed limits, ledger, and pricing cutoff. Cancellation while waiting for a flight leaves the ledger untouched. If a check fails after reserving but before the provider callback starts, the runtime withdraws only that invocation's unstarted reservation while holding the flight lock. After dispatch, a cancelled caller does not change accounting. Verified usage settles as usual, and unknown usage keeps the full reservation and halts further dispatch. Existing owner access, input projection, and pricing checks remain in force. Content-free model timing records only stage and numeric observations.

## 2026-12-08 live chat priority during the isolated WeChat trial

A return visit attempted two rounds of welcome generation and review, making eight calls without a visible welcome. Two committed chat replies triggered four understanding and experience extraction calls and two episode summary calls. The first summary's provider call held the shared flight for about 20 seconds. The chat turn started during that summary expired in the queue without dispatching to the provider.

The supervised owner-only chat history and session endpoints return no model welcome. Direct history reads and retries do not run greeting generation. Ordinary chat commits omit the paid post-reply understanding, experience, and episode summary tasks. Chat saves, raw memory, and foreground checks still follow their existing paths. The budget cap, cumulative count, pricing cutoff, and serial queue retain their existing enforcement. The stage-only guard keeps the regular production model-backed greeting and post-reply enrichment behavior.


## 2026-12-08 cold-launch welcome trial

The isolated WeChat preview starts a single account-bound welcome preparation after cold-launch authentication. The first ordinary chat entry displays the ready result or the existing default immediately, freezes that choice, and can send a message while preparation continues. History targets, pending-turn reads and app foreground returns do not start a new preparation. Welcome display is local to this launch; it does not add a message or model context to chat history. The backend deduplicates an identical launch key within the serving process and applies the current account gate.

Welcome preparation requests one Beijing `qwen3.7-flash-2026-07-15` text response that chooses from reviewed openings. It sends only time-of-day, whether the account has previously chatted, and the available opening lines. It does not send chat text, names or account identifiers. Invalid or unavailable results use the existing client fallback. The official documented whole-model input maximum is 991,808. Beijing's conservative upper pricing tier is CNY 1.2 per million input and CNY 4.8 per million output. With a configured 64-token output limit and the documented 10-token tolerance, reserve CNY 1.190525 per welcome request after rounding up. The existing pricing evidence cutoff applies. See https://help.aliyun.com/zh/model-studio/qwen3-7-flash and https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions.

The two durable gates protect welcome and conversation flights separately. Both paths use the same mutation lock, ledger, CNY 20 cap, and cumulative 200-call cap. Optional welcomes preserve capacity for the ordinary chat path. An unverified model identity, unknown usage or uncertain settlement still halts future spending. A process crash at dispatch may retain both the lane gate and the shared lock. Recovery reads the persisted ledger without acquiring the stale lock and leaves the full hold in place for operator review. Timing logs identify the fixed startup welcome stage without chat content or account IDs. The bounded smoke scope is one cold launch and one synthetic chat message through the normal owner-authenticated path.

## 2026-12-08 ordinary conversation follow-through

In the isolated supervised test, when the user explicitly has no topic, the assistant opens a short everyday topic, and the next user turn contributes a concrete matching detail, the normal response plan keeps that nearby invitation as context and adds one grounded thought when the ordinary safety result is already available. It otherwise retains the existing generation timing while classification completes. This uses the usual chat calls and leaves explicit pause, question limits, corrections, and safety handling in their existing paths. Short acknowledgments alone do not reactivate the invitation.
