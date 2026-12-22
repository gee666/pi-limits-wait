## Summary
- Keep provider failures recoverable through retries and optional ordered model fallback.
- Preserve runtime-owned authentication, target headers, hooks, and conversation continuity.
- Public integration uses extension lifecycle/provider events, session controls, UI, and telemetry.
- Unsupported interception uses `ModelRuntime.prototype.streamSimple` and `ExtensionRunner.prototype.createContext`.
- Main risks: Pi internal changes, cross-model credentials, stream commitment, reload ownership, and retry timing.

## Intent
Wait rather than abandon recoverable requests; respect explicit provider deadlines.
Prefer configured models in order, reclaim recovered models, and honor manual selections.
Never retry after substantive output or take over Pi's context-overflow recovery.
Keep retry summaries durable but outside model context; retain Anthropic OAuth identity while cleaning host prompts.
The master kill switch leaves only prompt cleaning enabled.

## Pi integration (public APIs)
`pi.on()` handles session/run/turn lifecycle, `model_select`, `before_provider_request`, and `cache_warming_decision`.
`pi.setModel()`, thinking-level controls, `ctx.modelRegistry`, and project trust support fallback selection/settings. Use pi-ai's `clampThinkingLevel()` for extension-assigned stream levels and model-switch notices; provider payload mapping and token budgets remain Pi-owned.
`pi.appendEntry()` stores retry metadata; `pi.events` emits versioned wait telemetry.
`ctx.ui` supports notifications, non-interactive status, and the TUI retry editor.
Provider response/payload callbacks and Pi's `isContextOverflow()` preserve native integration semantics, including LiteLLM context-window errors in Pi 1.5.0.
Response callbacks are observational: HTTP error bodies and native retry decisions remain provider-owned; only terminal failures enter this extension's retry policy.

## Internal Pi APIs
`src/stream.ts` patches `ModelRuntime.prototype.streamSimple` with a process-global, reload-owned trampoline.
Pi has no public failed-stream middleware that can own these retries and fallbacks.
`src/header-dispatch.ts` patches `ExtensionRunner.prototype.createContext`, maps registries to runners,
and calls `emitBeforeProviderHeaders` to dispatch hooks on freshly resolved fallback headers.
Exported classes do not make these interception points supported extension contracts.

## Weak points
One active extension/session runtime per process; concurrent SDK sessions are unsupported.
Fallback must discard source-bound secrets/options without dropping target hooks or native attribution.
A stream-level model switch retargets only the effective built-in `model` section on a request copy. Matching depends on Pi's section format; forced prompts, custom sections, and session history remain untouched.
Abort, committed output, user selection, probes, and reload race with pending attempts.
Explicit reset deadlines must prevent early probes; estimated limits permit silent probes.
Unknown errors deliberately retry broadly, while workspace-admin limits and Zhipu/Z.ai plan-exhaustion code 1308 use the bounded retry policy, even with HTTP 429 / Retry-After metadata.
OAuth prompt cleaning depends on Pi's exact identity/payload shape; cache-warming veto is last-override-wins.

## Tests
`npm run test:evergreen` runs unit tests, SDK integration, and the global-CLI evergreen e2e suite.
`npm test` includes strict TypeScript checking, runtime/HTTP retry and priority tests, and editor routing tests.
`src/__tests__/test-integration.ts` drives a real SDK session/extension runner with isolated dummy providers:
primary rate limit -> fallback unknown error -> retry success; asserts model commitment, one accurate summary,
the target model section on each provider attempt without rewriting the transcript, no failed assistant turns,
next-turn continuity, and exclusion of summary metadata from model context.
`npm run test:e2e:evergreen` uses `scripts/test-evergreen-e2e.mjs`, real global Pi print/JSON mode,
ignored stdin, local retry/kill-switch/waiting-disabled cases, and a live model with persisted-session checks.
Retry cases explicitly enable waiting; `PI_LIMITS_WAIT_DEFAULT_WAITING=false` must surface even classified rate limits without retrying. The live smoke also disables extension waiting so provider quota errors fail promptly.
The print-mode regression injects the Codex `WebSocket closed 1006 Connection ended` provider error
with native and unknown-error retries disabled, then verifies one retry, a successful exit, and durable retry metadata.
CLI selection is `EVERGREEN_PI_BIN` or `pi` on PATH; live model selection is `EVERGREEN_E2E_MODEL`.
Existing `npm run test:e2e` remains a separate optional RPC suite requiring piped stdin;
it covers broader transport hooks, tools, compaction, abort, replacement, reload, and fallback headers.
RPC is not run by evergreen because its protocol inherently requires stdin.
No lint task is configured. Test only the latest Pi release; live access is required, not silently skipped.

## Relevant changelog topics
Watch ModelRuntime streaming/auth/header composition, ExtensionRunner context/header dispatch, and reload lifecycle.
Watch provider callbacks/stream events, context-overflow recovery, OAuth identity/system updates, and cache warming.
Pi 1.5.1 retry/provider changes pass the evergreen suite: dropped-stream native retries, Anthropic message threads/full-request fallback,
idle cache warming, lazy-loading/auth cancellation, OAuth-save shutdown, Responses session affinity, and omitted disabled tools need no extension changes.
Pi 1.5.2 compatibility: Anthropic OAuth's Claude Code version header remains runtime-owned; prompt cleaning and fallback header dispatch do not override it.
Missing-cwd Continue/Fork/Cancel and failed-import cleanup remain host-owned: this extension does not switch/import sessions or persist cwd choices, and refreshes its context on `session_start` after replacement.
Pi 1.6.0 compatibility: classify `Connection closed` and socket-only `EPIPE` as network failures, alongside ECONNRESET/ETIMEDOUT, so exhausted native retries still use the network wait policy even with unknown-error retries disabled.
Codex connection renewal/maxTokens, model defaults/reasoning validation, and Anthropic thread routing remain provider-owned; this extension does not rewrite them. SDK reload's `session_start` refreshes the context/editor through the existing handler; single RPC lifecycle dispatch needs no workaround.
Pi 1.6.1 compatibility: `after_provider_response` now covers HTTP failures and native retry attempts. Do not throw from response observation: that preempts native retries and discards error-body diagnostics (including context overflow). HTTP tests verify one provider invocation across native retries, exactly-once response callbacks, and overflow body preservation.
The all-models-frozen abort test explicitly enables freezing rather than inheriting the user's environment switch.
Broader native temporary-failure retries, Google prompt-block diagnostics, plugin_request_too_large compaction exclusion, and catalog/default changes remain Pi-owned; no model IDs or compaction policy are overridden here.
Pi 1.7.0 compatibility: Copilot foreground caching and reasoning continuity, Codex/MAI-Code system updates, and Bedrock reasoning stay provider-owned. The existing veto still stops Copilot Claude background warming. Fallbacks resolve explicit IDs through Pi's registry; replace retired IDs in fallback settings.
Pi 1.8.0 compatibility: Google `MALFORMED_RESPONSE`, Bedrock `Too many tokens`, and upstream SSE gateway retries remain native. OpenCode Go's decoded-body limit is passed through for Pi compaction without an extension retry. Codex WebSocket history and Claude/Gemini thinking signatures remain provider-owned.
Pi 1.9.1 compatibility: Radius defaults remain registry-owned. Replace explicit `radius/balanced` fallback entries with `radius/deepseek-v4.1-flash` or another available model.
Pi 1.10.0 compatibility: fallback reasoning follows target capabilities, including Astra's mandatory reasoning and llama.cpp's sparse template levels. Supported `off` stays off, including on Qwen Token Plan; Pi owns provider toggles and budget caps.
Pi 1.11.0 compatibility: Pi retires model runtimes and settles their credential writes; extension shutdown still cancels its own pending retries. Fallback eligibility checks configured auth only; stream attempts resolve credentials and can refresh OAuth. Target override headers, provider API routing, Claude schema retries, and Radius gateway isolation remain Pi-owned.
Watch model selection/thinking levels, project trust, custom-entry persistence, and JSON/RPC UI protocols.
