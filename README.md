# Pi Limits Wait

[![npm](https://img.shields.io/npm/v/oira666_pi-limits-wait?style=flat-square&logo=npm&logoColor=white&label=npm&color=7c3aed)](https://www.npmjs.com/package/oira666_pi-limits-wait) [![node](https://img.shields.io/badge/node-%3E%3D22.19-7c3aed?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)

Pi extension that keeps requests alive when a provider rate-limits you or returns `server_is_overloaded`.

## Install

```bash
pi install npm:oira666_pi-limits-wait
```

Restart Pi or run `/reload` after installing.

Tested against Pi 1.12.0.

## What it does

- Works with model providers that use `ModelRuntime.streamSimple`.
- Intercepts the current runtime without registering synthetic providers; every retry and fallback re-enters Pi's normal provider/auth/base URL/configured-header composition, including OAuth refresh when a request needs it.
- Stops background cache warming via `cache_warming_decision` while retry interception is enabled, preventing background refreshes from triggering foreground retries or fallbacks. Normal request caching is unchanged. With `PI_LIMITS_WAIT_DISABLE_ALL_WAITING=true`, Pi's cache-warming policy is left untouched. As with any handler for this event, a later extension can override the decision.
- Reload-safe ownership ensures `/reload` transfers interception cleanly and aborts waits still owned by the previous extension instance. The interception has one process-global active extension owner, matching the interactive Pi CLI's single active session runtime lifecycle; SDK processes running multiple concurrent Pi sessions are not supported.
- On rate-limit errors (`429`, `rate_limit`, `too many requests`, quota/reset messages), waits and retries in a loop. With `PI_LIMITS_WAIT_DEFAULT_WAITING=false` it never waits: it only switches between fallback models (see [Environment variables](#environment-variables)).
- Remembers provider retry timing exposed through response callbacks or provider errors (`retry-after`, `retry-after-ms`, `retry in ...`, reset messages). Explicit provider retry/reset deadlines are always honored: no early probes occur during that period (unless a wait is manually skipped).
- If no retry timing is available for a rate limit, waits 30 minutes before retrying.
- On `server_is_overloaded`, waits 5 minutes, then retries. If the provider is still overloaded after Pi's normal retries, it waits another 5 minutes and repeats.
- On transient network/transport failures — including undici idle-timeout aborts (`UND_ERR_HEADERS_TIMEOUT` / `UND_ERR_BODY_TIMEOUT`), `fetch failed`, `terminated`, `ECONNRESET`, `ETIMEDOUT`, etc. — treats the error as retryable with a short backoff (default 15s, or the provider's `retry-after`) instead of giving up. This prevents a stalled streaming request from turning into a silent hang.
- Leaves context-overflow recovery entirely to Pi. The extension uses Pi's own `isContextOverflow()` detector and immediately surfaces matching failures without waiting, retrying, or selecting another fallback. If the overflow came from a fallback already attempted for the request, the extension makes that attempted model current when Pi is still on the request's original model and accepts the switch; it never overrides a newer user model selection. Pi intentionally ignores overflow errors from non-current models. Successful over-window responses and zero-output length stops also pass through unchanged, allowing Pi to compact and perform its built-in recovery.
- For any other (unclassified) provider error — including an API `Internal server error` and HTTP `400`/`403` failures — waits and retries the same model. There is deliberately no permanent-HTTP-status allowlist. This retry-all behavior is enabled by default and uses a configurable retry limit and interval; it does not alter model-limit wait intervals. ChatGPT Business workspace-admin usage limits and Zhipu/Z.ai plan-exhaustion code `1308` use this bounded policy, even when accompanied by HTTP `429` or `Retry-After`, rather than an endless timed-limit loop. Disable `PI_LIMITS_WAIT_DEFAULT_WAITING` to surface them immediately (after trying any fallback models), matching Pi's non-retryable classification; the provider's error guidance is preserved.
- Reports retry/fallback waits in chat notifications without adding persistent TUI status lines.
- In non-interactive hosts (`rpc` and `json` modes) the extension never reports a planned retry as an error. While it is waiting to retry, it publishes `info`-level liveliness notifications (plus a `setStatus` entry) describing what it is doing, how long it will wait, and why. An `error`-level notification is emitted only when the extension stops retrying and surfaces the terminal failure. See [Non-interactive (RPC) reporting](#non-interactive-rpc-reporting).
- During a wait, pressing Enter in an empty editor retries immediately. Typed commands, autocomplete, and model-picker navigation still work normally. Choosing another model with `/model` immediately ends the pending wait and tries that exact model, even if it was previously marked unavailable.
- Keeps a manually chosen model ahead of the configured priority list until it fails. After failure, normal retry/fallback rules apply and subsequent calls use the configured order again.
- Optionally falls back to configured models when the current/default model is rate-limited. Every fallback to a different model—even on the same provider—deliberately discards request-owned credentials, headers, environment overrides, and provider-specific options so the target runtime resolves its own configuration.
- Preserves Pi's `before_provider_request` / `after_provider_response` callback flow. When Pi's exact Anthropic OAuth identity block is present, sanitises both the initial prompt and later system-message updates, repeating the Claude Code identity in textual updates. User/assistant messages and tool blocks stay untouched. Pi remains responsible for initial OAuth identity insertion and authentication; this does not repair invalid credentials.

### Unsupported interception limitation

Pi 1.4.0 has no public stream middleware that can intercept a failed provider stream, wait, and re-enter `ModelRuntime` for another attempt. For that reason, limits-wait still installs a reload-safe trampoline on `ModelRuntime.prototype.streamSimple`. This is an unsupported internal interception point and could require changes when Pi changes `ModelRuntime`; it also assumes the interactive CLI's one active session runtime per process. SDK processes with multiple concurrent Pi sessions are not supported.

`after_provider_response` is preserved for observers, but cannot replace stream-error interception or own retry/fallback control flow. Pi 1.4.0 also does not expose the active header dispatcher to extensions. To preserve `before_provider_headers` on different-model fallbacks without replaying arbitrary source-bound `transformHeaders` closures, limits-wait intercepts exported `ExtensionRunner.prototype.createContext` to associate the active registry with its runner, then calls `emitBeforeProviderHeaders` on freshly resolved target headers. This is another unsupported integration point, isolated in `src/header-dispatch.ts`. Target auth, endpoint, configured headers and native client attribution remain runtime-owned; hook insertions and `null` deletions apply to the target, including attribution assembled after the hook. Client identity and provider-stream instrumentation are retained across fallback. Standalone SDK calls without an active extension runner still discard source transforms.

## Compatibility tests

Run `npm run test:evergreen` for the strict TypeScript check, unit tests, integration tests, and required global-CLI e2e tests. Also run `npm run pack:check` before release. There is no separate build or lint task.

Evergreen e2e uses `$EVERGREEN_PI_BIN` (or `pi` on PATH) with stdin ignored. Set `$EVERGREEN_E2E_MODEL` to the live model, e.g. `openai-codex/gpt-6-luna:low`. It exercises a real rate-limit/retry transport, OAuth prompt cleaning, the kill switch, durable retry summaries outside model context, session resume, and a live two-turn conversation using normal Pi authentication. Missing CLI or model access fails rather than skips. Temporary sessions are removed afterward. See [EVERGREEN.md](EVERGREEN.md) for the intent and compatibility risks.

The separate `npm run test:e2e` suite is a legacy RPC diagnostic; unlike Evergreen's print-mode tests it requires a command pipe on stdin.

`test:e2e` requires `PI_EVERGREEN_PI_BIN` pointing to the installed global Pi executable. It explicitly loads this checkout and never installs a CLI. Loopback HTTP tests use dummy OAuth-shaped credentials in an isolated agent directory and exercise retries, tools, prompt changes, manual/overflow compaction, abort, session replacement, and reload. They also verify real cross-provider fallback headers (target insertion/deletion, native attribution, source-secret exclusion and parsed-stream events) across multiple turns and lifecycle transitions, plus OpenAI Responses workspace limits with retry-all enabled/disabled and Pi auto-retry enabled. A negative control without the extension proves the transport assertions detect prompt leaks.

The required live two-turn smoke uses normal Pi authentication without reading credential files. Configure it with `PI_EVERGREEN_E2E_PROVIDER`, `PI_EVERGREEN_E2E_MODEL`, and `PI_EVERGREEN_E2E_REASONING` (defaults: `openai`, `gpt-6-luna`, `medium`). It captures request bodies, never auth headers, and removes its repository-local temporary artifacts afterward. Missing CLI or model access fails the suite rather than skipping coverage.

## Non-interactive (RPC) reporting

In RPC/JSON mode Pi turns `ctx.ui.setWorkingMessage()` into a no-op, so the interactive countdown is invisible to clients. To keep those clients informed without misreporting recoverable situations as failures, the extension separates progress from failure:

| Situation | RPC output |
| --- | --- |
| Rate limit, overload, auth refresh, network error, unknown error, frozen model — a retry/fallback is still planned | `extension_ui_request` `notify` with `notifyType: "info"`, repeated every `PI_LIMITS_WAIT_LIVELINESS_INTERVAL` seconds while waiting, plus a `setStatus` entry under key `oira666.pi-limits-wait` |
| Wait finished, retry started, or request completed | The `setStatus` entry is cleared |
| Retries exhausted / retrying disabled — the request ends with a provider error | one `extension_ui_request` `notify` with `notifyType: "error"` describing the model and the final error, alongside the normal terminal `error` event |
| Aborted by the client | no error notification (abort is not a failure); the status entry is cleared |

Liveliness messages include the retry reason, the model, the remaining wait, and the originating error message, e.g.:

```
⏳ pi-limits-wait: rate limited on anthropic/claude-sonnet-4-5; still alive, waiting 12m 04s before the next retry. Why: HTTP 429 retry-after-ms 724000
```

Interactive (TUI) behavior is unchanged: retry notices remain `warning`-level chat notifications with the live countdown, and no duplicate error notification is added because the terminal error event is already rendered in the transcript.

### Structured status channel

Since 0.5.7 the extension publishes a **second, machine-readable** `setStatus` entry beside the prose one, under its own key:

```
{"type":"extension_ui_request","id":"<uuid>","method":"setStatus",
 "statusKey":"oira666.pi-limits-wait.json","statusText":"<minified JSON>"}
```

The prose key `oira666.pi-limits-wait` is **unchanged** in text, key, cadence and clearing semantics, so a host that only knows 0.5.6 is unaffected. The JSON key is published on exactly the same schedule as the prose notice (immediately when a wait starts, then every `PI_LIMITS_WAIT_LIVELINESS_INTERVAL` seconds while waiting) and only in non-interactive (`rpc`/`json`) hosts. A blank/absent `statusText` under this key is the end-of-window marker.

`statusText` is one minified JSON line:

```json
{"v":1,"ext":"0.6.0","event":"wait","waitId":"wait-mfk3z1-7","periodId":"period-3","reason":"rate-limit","message":"⏳ pi-limits-wait: rate limited on anthropic/claude-sonnet-4-5; still alive, waiting 12m 04s before the next retry. Why: HTTP 429 retry-after-ms 724000","error":"HTTP 429 retry-after-ms 724000","model":{"provider":"anthropic","id":"claude-sonnet-4-5"},"plannedDurationMs":1800000,"plannedDeadline":1786000000000,"startedAt":1785998200000,"remainingMs":724000,"attempt":null,"maxAttempts":null,"livelinessIntervalMs":15000,"controlFile":"/tmp/ram-pi-.../limits-wait.control"}
```

End of a wait (published once, immediately before both keys are cleared):

```json
{"v":1,"ext":"0.6.0","event":"wait_end","waitId":"wait-mfk3z1-7","reason":"rate-limit","message":"…","error":"…","plannedDurationMs":1800000,"plannedDeadline":1786000000000,"startedAt":1785998200000,"remainingMs":0,"attempt":null,"maxAttempts":null,"livelinessIntervalMs":15000,"controlFile":"…","outcome":"skipped","actualElapsedMs":41233}
```

Terminal give-up (the extension has stopped retrying and surfaces the final error):

```json
{"v":1,"ext":"0.6.0","event":"give_up","waitId":null,"reason":null,"message":"anthropic/claude-sonnet-4-5 failed and pi-limits-wait is not retrying: …","error":"…","plannedDurationMs":null,"plannedDeadline":null,"startedAt":null,"remainingMs":null,"attempt":null,"maxAttempts":null,"livelinessIntervalMs":15000,"controlFile":"…"}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | `1` | Payload schema version. Bumped only on a breaking change. |
| `ext` | string | Extension version that produced the frame, e.g. `"0.6.0"`. |
| `event` | `"wait"` \| `"wait_end"` \| `"give_up"` | Liveliness tick, end of a wait, or terminal give-up. |
| `waitId` | string \| null | Correlates every frame of one wait. `null` only for `give_up`. |
| `periodId` | string (optional) | Retry-period id, when the wait belongs to one. |
| `reason` | `"rate-limit"` \| `"overloaded"` \| `"authentication"` \| `"model-frozen"` \| `"network"` \| `"retry"` \| `"weekly-budget"` \| null | `null` only for `give_up`. |
| `message` | string | The same human text published on the prose channel (≤500 chars, single line). |
| `error` | string \| null | Normalised originating provider error (≤500 chars). |
| `model` | `{provider,id}` (optional) | Model the wait applies to, when known. |
| `plannedDurationMs` | number \| null | Planned wait length. |
| `plannedDeadline` | number \| null | Epoch ms when the retry is planned. |
| `startedAt` | number \| null | Epoch ms when the wait began. |
| `remainingMs` | number \| null | `max(0, plannedDeadline - now)` at publish time; `0` on `wait_end`. |
| `attempt` | number \| null | 1-based extension-created attempt. Only the unknown-error path counts attempts; classified waits send `null`. |
| `maxAttempts` | number \| null | `PI_LIMITS_WAIT_MAX_RETRY + 1`, or `null` when not applicable. |
| `livelinessIntervalMs` | number | Publishing interval, so a consumer can compute staleness itself. |
| `controlFile` | string \| null | The path this process polls for skip tokens, or `null` when disabled. |
| `outcome` | `"waited"` \| `"skipped"` \| `"aborted"` (optional) | `wait_end` only. |
| `actualElapsedMs` | number (optional) | `wait_end` only. |

Set `PI_LIMITS_WAIT_STATUS_JSON=false` to suppress this channel entirely and restore exact 0.5.6 wire behavior. `PI_LIMITS_WAIT_DISABLE_ALL_WAITING=true` also suppresses it (nothing is published and no control file is polled).

The payload type is exported for TypeScript hosts:

```ts
import {
  LIVELINESS_JSON_STATUS_KEY,
  type LimitsWaitStatusPayload,
} from "oira666_pi-limits-wait";
```

### Skipping a wait from the host

To skip a wait without changing models, set `PI_LIMITS_WAIT_CONTROL_FILE` to an absolute path (one per pi process; the extension echoes it back as `controlFile` in every structured frame). While — and only while — a wait is in progress, the extension polls that path once per second from the countdown ticker it already runs. Signals are deliberately **not** used: `SIGUSR2` with no handler installed terminates the process, and a signal cannot carry a `waitId`.

Write a token to make the extension stop waiting and retry immediately:

```json
{"action":"skip","waitId":"wait-mfk3z1-7","issuedAt":1785998240123,"by":"ramcore"}
```

- `action` must be `"skip"`; anything else is ignored.
- `waitId` must equal the current wait's `waitId` (from the structured frame), or the wildcard `"*"` for "skip whichever wait is current".
- `issuedAt` is epoch ms and must be `>= startedAt` of the current wait.
- Writers should write a temp file and rename it into place (atomic move) so a partial read is impossible.

The extension consumes a token by atomically renaming the canonical control path to a unique `.consumed-<waitId>-<random>` path in the same directory, then reading and validating that claimed file. It removes only the unique claimed path. A writer may therefore rename a newer token onto the canonical path immediately after the claim without cleanup deleting that replacement. An accepted claim settles the wait with `outcome: "skipped"`, so the retry proceeds normally and a `wait_end` frame with `"outcome":"skipped"` is published. Polls are serialized; a slow filesystem operation cannot overlap the next one-second tick.

Two content guards ensure a claimed leftover token can never skip a **later** legitimate wait: (a) `waitId` equality — a token written for wait *N* cannot match wait *N+1*'s freshly generated id; (b) `issuedAt >= startedAt` — a `"*"` token issued before this wait began is rejected. Claimed malformed, stale, and non-matching files are discarded, while any newer token at the canonical path is left untouched. The extension deliberately does not unlink the canonical path at wait start, because that would race with a token written microseconds earlier.

A missing or unclaimable control path is silently ignored. If `PI_LIMITS_WAIT_CONTROL_FILE` is unset (or all waiting is disabled), no filesystem access happens at all.

## Wait event contract

Every positive extension-managed wait emits public telemetry on Pi's shared event bus. Import the channel constant and payload union from the package entry point:

```ts
import {
  LIMITS_WAIT_EVENT_CHANNEL,
  type LimitsWaitEventPayload,
} from "oira666_pi-limits-wait";

pi.events.on(LIMITS_WAIT_EVENT_CHANNEL, (data) => {
  const event = data as LimitsWaitEventPayload;
  // event.version === 1; event.phase is "start" or "end"
});
```

The versioned, namespaced channel is `oira666.pi-limits-wait.wait.v1`. No event is emitted for a zero/negative-duration wait.

Both phases contain:

- `version: 1`, `phase`, and a correlating `waitId`;
- optional `periodId` for the associated extension retry period;
- `reason` (`rate-limit`, `overloaded`, `authentication`, `model-frozen`, `network`, `retry`, or `weekly-budget`);
- `plannedDurationMs`, `plannedDeadline`, and `startedAt` (`plannedDeadline`/`startedAt` are Unix milliseconds);
- optional `model: { provider, id }` and a normalized `error` string.

The `end` phase additionally contains `endedAt`, `actualElapsedMs`, and `outcome: "waited" | "skipped" | "aborted"`. Start and end are emitted for normal completion, Enter-to-skip, Escape, signal abort, and pre-aborted positive waits. Telemetry is observational: event-bus failures are isolated and cannot cancel or alter a wait.

## Session retry summaries

A retry period begins only when a failure will lead to another extension-created attempt or fallback. For each contiguous extension-managed retry period/stream, limits-wait queues one standard Pi custom entry and appends it after the associated assistant turn (normally on `turn_end`, with `agent_end` and `session_shutdown` as duplicate-safe fallbacks):

```json
{
  "type": "custom",
  "customType": "limits-wait",
  "data": {
    "totalWaitingTime": 12.345,
    "reasons": ["HTTP 429 retry-after-ms 10000", "fetch failed"],
    "retries_total": 2
  }
}
```

`totalWaitingTime` is actual elapsed extension wait time in seconds, not the planned duration. `reasons` contains whitespace-normalized error messages, deduplicated while preserving first-seen order. `retries_total` counts attempts/fallbacks created by this extension: the initial provider request and retries performed internally by a provider SDK do not count; an immediate fallback or zero-wait retry does count. A wait aborted before another attempt does not create a retry count by itself.

Pi custom entries created with `pi.appendEntry()` do not participate in LLM context. The summary is transcript metadata only.

## Optional fallback models

By default, if you do not configure fallback models, the extension behaves exactly as before: it waits for the current model's limit to reset and retries.

To enable automatic model fallback, add `fallback-models` to a `limits-wait.json` file.

For trusted projects, the extension searches the current working directory, then its parent, and continues up to the filesystem root. It stops at the first directory containing `.limits-wait.json` or `.pi/limits-wait.json`. Only that directory supplies project settings; more distant ancestors are ignored. If no project settings exist anywhere in that chain, only global and agent settings apply.

The extension reads the following files in order; later files override earlier ones. Global and agent settings remain defaults even when a project file is found:

| Location | Scope | Trust behavior |
|----------|-------|----------------|
| `~/.config/.pi/limits-wait.json` | Global defaults | Always loaded |
| `<Pi agent dir>/limits-wait.json` (for example `~/.pi/agent/limits-wait.json`, or `PI_CODING_AGENT_DIR/limits-wait.json`) | Pi agent directory | Always loaded |
| `<nearest settings directory>/.limits-wait.json` | Project override | Loaded only when `ctx.isProjectTrusted()` is `true` |
| `<nearest settings directory>/.pi/limits-wait.json` | Pi project override | Loaded only when `ctx.isProjectTrusted()` is `true` |

An empty or malformed file still selects its directory and stops ancestor lookup. Malformed files produce warnings rather than silently selecting another ancestor.

For an untrusted project, both project-local paths and all ancestor settings are ignored completely, including malformed-file warnings; global and agent settings still apply. The trust decision is Pi's effective session trust, including temporary/CLI trust decisions. The same rule is applied every time settings are reread before an LLM call.

Example:

```json
{
  "probe-interval-seconds": 60,
  "prefer-the-same-model": true,
  "fallback-models": [
    {
      "provider": "anthropic",
      "modelname": "claude-sonnet-4-5",
      "reasoning effort": "medium",
      "weekly-limit-reserve": "40%",
      "release-reserve-before-reset": "5h"
    },
    {
      "provider": "openai",
      "modelname": "gpt-5.1-codex"
    }
  ]
}
```

The model the chat starts with is always tried first. `fallback-models` is an ordered list of alternatives used only when that model is unavailable; listing the startup model lower does not demote it or try it twice. Replace any old Radius `balanced` entry with an available Radius model. Pi 1.11.0 uses your account's Radius recommendation when no model is selected or saved; explicit fallback entries still need a model ID.

Each `fallback-models` entry supports:

- `provider` — required. The Pi provider name, for example `anthropic`, `openai`, `google`, etc.
- `modelname` — required. The model id/name as Pi knows it.
- `reasoning effort` — optional. One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. If omitted, Pi's current/default reasoning level is used. Pi's model-specific rules adjust unsupported levels, including `off` on models that require reasoning.
- `weekly-limit-reserve` — optional. The share of this model's weekly subscription limit to keep unused, as a percentage string such as `"40%"` (bare numbers are rejected with a warning). With `"40%"` the model is used until only 40% of its weekly limit is left (60% used). The extension then treats it as unavailable until the weekly limit resets and more than 40% is left again. The request that reported the usage still completes; later requests move to the next fallback. If no other model is usable, the extension waits for the reset like a rate limit, using reason `weekly-budget`. A `⛔ Weekly limit reserve reached on …` warning, and the final error if it gives up, show the usage, the setting and the reset time, so this is never confused with a provider rate limit. To apply it to the startup model, list that model in `fallback-models`.
- `release-reserve-before-reset` — optional, used together with `weekly-limit-reserve`. Hours as a string such as `"5h"` or `"1.5h"` (up to `168h`; other units are rejected with a warning). Within this time before the weekly reset, the reserve no longer applies and the model is used again, because the unused reserve would be lost at the reset anyway. With `"40%"` and `"5h"`, a model that reached its reserve is skipped until 5 hours before the reset and then used normally. It has no effect when the provider does not report the reset time.

  Weekly usage is read from successful responses: Anthropic `anthropic-ratelimit-unified-7d-utilization`/`-reset` headers (Claude subscriptions), and OpenAI Codex `x-codex-{primary,secondary}-*` headers or `codex.rate_limits` WebSocket events (ChatGPT subscriptions; the window lasting 7 days or more is used). The setting has no effect on providers that do not report weekly usage. If the reset time is missing, the model is re-checked once an hour.

Top-level settings keys:

- `probe-interval-seconds` — optional. How often a higher-priority model with an estimated limit/freeze is silently re-probed. Explicit provider retry/reset deadlines are never probed early. Default `60`, `0` disables probing. `PI_LIMITS_WAIT_PROBE_INTERVAL` overrides it. Both sources accept only safe non-negative integers (numeric strings are also accepted); values above 2147483 seconds are capped. Invalid file values use the default, and invalid environment values use the file value or default.
- `prefer-the-same-model` — optional, `true` or `false` (default `false`). It is a top-level key next to `fallback-models`, not an entry inside the list. When `true`, each fallback first tries the model the chat started with, if the fallback's provider offers it. The extension then uses the configured fallback model only when that provider does not have the startup model, has no auth for it, or the startup model is limited there. The startup model keeps its reasoning level. If the same model is listed in `fallback-models`, its configured reasoning level applies until you choose a model or reasoning level.

  Example: the chat starts on `anthropic/claude-sonnet-4-5` with `medium` reasoning, and the list is `anthropic-alex/claude-opus-4-5` (high), `openai/gpt-5.1-codex` (high), `anthropic-work/claude-opus-4-5` (high). With the setting on, the effective order is:

  1. `anthropic/claude-sonnet-4-5` (medium), the startup model
  2. `anthropic-alex/claude-sonnet-4-5` (medium), the startup model on the first fallback's provider
  3. `anthropic-alex/claude-opus-4-5` (high), used only if Sonnet is unavailable on `anthropic-alex`
  4. `openai/gpt-5.1-codex` (high). OpenAI has no Sonnet, so the configured model is used.
  5. `anthropic-work/claude-sonnet-4-5` (medium). When the work moves on from OpenAI to a provider that has Sonnet, Sonnet and `medium` come back.
  6. `anthropic-work/claude-opus-4-5` (high)

  The startup model is the one Pi started with or the last one you selected in Pi or over RPC. Changing only the reasoning level updates the preference without changing the model or provider order. Automatic switches and provider-specific limits on reasoning levels do not overwrite your choice.

Fallback priority and manual selection:

1. The startup model comes first, followed by `fallback-models` from top to bottom with duplicates removed. With `prefer-the-same-model`, each entry is preceded by the startup model on that entry's provider, when available. A healthy startup model is never replaced just because another model appears earlier in the configured list. Unrelated model calls and internal synthetic models are not rerouted.
2. A manual model change overrides that priority, whether the chosen model is listed or not. Calls stay on that model without probing higher-priority models while it works. If it fails, the override ends and normal retry/fallback rules apply. After failover, the configured list controls priority again; recovery of the manually chosen model does not restore its override. Abort and context-overflow recovery do not cancel the override. Without an override, each LLM call starts at the top of the order and uses the highest-priority available model.
3. If the active model becomes rate-limited, the extension immediately moves down to the next usable model in the order.
4. As soon as a higher-priority model works again, the next call goes back to it and Pi's active model is switched back automatically. That happens in three ways:
   - the remembered limit for that model expires;
   - the model answers a probe (see below);
   - successful output clears the limit/freeze known when its attempt began, but never a newer concurrent failure. Committed streams are never interrupted to reclaim a model.
5. A higher-priority model with an estimated limit/freeze (no explicit provider timing) is eligible for a probe every **`probe-interval-seconds`** (default 60s), on the next LLM call or while waiting with all candidates blocked. Explicit provider `Retry-After` and reset deadlines always block early probes, regardless of this interval; `0` disables early probes altogether. Manual wait skipping can still retry immediately. Probes and their recoverable failures are silent: no probe notices or retry/freeze warnings are shown. A probe is one normal request sent to that model instead of the current fallback:
   - if it succeeds, the model is reclaimed immediately and the request continues on it;
   - if it fails before output is committed, it costs just one attempt—even for HTTP 403, network or unknown errors—then falls back down the order and postpones the next probe by another interval. Abort and context-overflow errors remain terminal rather than triggering fallback. With freezing disabled, unknown/HTTP 403 probe failures only postpone probes of the existing limit (without extending its deadline or creating a freeze); that candidate is exhausted for the current request. Exhausted and not-yet-due blocked candidates are skipped, and if no eligible candidate remains the unknown error is surfaced rather than looping or waiting on a freeze.
6. When *every* configured model is unavailable, the extension waits — but only until the earliest deadline **or the next eligible probe**, whichever comes first (never probing before an explicit provider deadline), so recovery is never delayed by a long remembered deadline.
7. Rate-limit/freeze memory lives only in memory and is cleared when Pi restarts.

The extension rereads these files before every LLM call, so changes made during a long-running task take effect on the next LLM call without restarting Pi or using `/reload`. Tool calls do not trigger a settings read. When the settings are loaded, the extension shows the full usable fallback model list. When models become rate-limited, it reports the wait in chat notifications.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PI_LIMITS_WAIT_DISABLE_ALL_WAITING` | `false` | Master kill switch for this extension's error handling, retries, fallbacks, freezing, waiting, notifications, telemetry, and retry summaries. Set to `true` (also accepts `1`, `yes`, `on`) to leave only Anthropic OAuth system-prompt cleaning enabled; requests continue through Pi's normal runtime, including its normal Anthropic headers. This takes precedence over every setting below. |
| `PI_LIMITS_WAIT_DEFAULT_WAITING` | `true` | Whether the extension ever waits. Set to `false` (also accepts `0`, `no`, `off`) to never wait or retry the same model: on a rate limit, overload, authentication, network or unknown error it immediately moves to the next usable `fallback-models` entry, and surfaces the last error once none is left (or at once without fallback models). Model switching itself is controlled by `fallback-models`. Useful for hosts such as proxies that must answer promptly. |
| `PI_LIMITS_WAIT_MAX_RETRY` | `999999` | Maximum extension-created retries for an unclassified/unknown provider error. The initial failed request and provider-internal retries do not count. HTTP 400/403 remain eligible. Must be a non-negative integer. |
| `PI_LIMITS_WAIT_LIVELINESS_INTERVAL` | `15` | Seconds between liveliness notifications published while waiting in non-interactive (`rpc`/`json`) modes. Must be a non-negative integer; values below 1 second are clamped to 1 second. Ignored in TUI mode. Also drives the structured status channel and is reported inside it as `livelinessIntervalMs`. |
| `PI_LIMITS_WAIT_STATUS_JSON` | `true` | Whether the machine-readable status channel (`statusKey` `oira666.pi-limits-wait.json`) is published in non-interactive modes. Set to `false` (also accepts `0`, `no`, `off`) to restore exact 0.5.6 wire behavior. The prose channel is never affected. |
| `PI_LIMITS_WAIT_CONTROL_FILE` | *(unset)* | Absolute path of the out-of-band control file polled once per second **while waiting**, used by the host to skip the current wait and retry immediately. Unset disables the feature and all filesystem access. See [Skipping a wait from the host](#skipping-a-wait-from-the-host). |
| `PI_LIMITS_WAIT_PROBE_INTERVAL` | `60` | Seconds between silent re-probes of a higher-priority model with an estimated rate limit or freeze. Explicit provider retry/reset deadlines always block early probes. Lower values return to the preferred model sooner when no provider timing is known, at the cost of more rejected probe requests; `0` disables probing, so a model is only reconsidered when its remembered deadline expires. Overrides the `probe-interval-seconds` settings key. Must be a safe non-negative integer; fractions, Infinity and unsafe values are rejected. Both file and environment values above 2147483 seconds are capped to Node's reliable timeout range. Invalid environment values use the file setting (or default). |
| `PI_LIMITS_WAIT_RETRY_INTERVAL` | `5` | Seconds to wait between unclassified/unknown provider-error retries. Must be a non-negative integer (values above 2147483 are capped to Node's maximum reliable timer delay). This does not affect model-limit wait intervals. |
| `PI_LIMITS_WAIT_FREEZING_ENABLED` | `true` | When a model keeps failing with a non-retryable error, it is normally "frozen" for 10 minutes and skipped in favour of other configured models. Set this to `false` (also accepts `0`, `no`, `off`) to disable freezing entirely: the extension will instead try each configured candidate once (after the bounded retries) and then surface the error, never blocking on a long "model-frozen" wait. Useful for non-interactive / subagent runs where no one can press Enter to skip. |

## Development

```sh
npm ci
mkdir -p tmp
TMPDIR="$PWD/tmp" npm test
npm run pack:check
```

`npm test` runs `npm run check` and the tests against the installed development dependencies. Tests target only the latest npm Pi release; update the pinned Pi development dependencies before testing a newer release. Before each release, update the tested version above and the Pi peer dependency baseline after all checks pass. No lint command is configured.

`npm test` covers retries against a local HTTP server and editor focus/key routing without live model calls. `npm run test:evergreen` adds integration and live global-CLI e2e coverage; README snippets are not separately executed.

## License

MIT
