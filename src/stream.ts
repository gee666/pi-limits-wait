import { ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PROBE_INTERVAL_MS } from "./constants.js";
import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  isContextOverflow,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
  type ProviderResponse,
} from "@earendil-works/pi-ai";
import {
  clearUnavailability,
  blockedState,
  markProbeAttempt,
  nextAttemptCandidate as findAttemptCandidate,
  postponeProbe,
  unavailabilitySnapshot,
  configuredAttempt,
  earliestCandidateWakeup as findCandidateWakeup,
  fallbackEnabled,
  formatModel,
  getPrimaryModel,
  initialAttempt,
  isFallbackEligibleModel,
  modelKey,
  notifyRetryableError,
  notifyRetryingAfterError,
  rememberNonRetryableFailure,
  rememberRateLimit,
  switchPiModel,
  unavailableCandidatesSummary,
} from "./models.js";
import { withAttemptResponseObserver } from "./response-observer.js";
import { fallbackHeaderTransform, installHeaderDispatch } from "./header-dispatch.js";
import { retargetModelSection } from "./prompt.js";
import { errorMessageWithCauses, getRetryableError, isAbortMessage, parseRetryDelayMs, retryAfterHeaderMs } from "./retry-errors.js";
import type { RetryPeriodTracker } from "./retry-summary.js";
import { loadFallbackSettings } from "./settings.js";
import { state } from "./state.js";
import type { FallbackModel, RetryReason, RetryableError, RuntimeStreamSimpleFn } from "./types.js";
import {
  clearLivelinessStatus,
  clearModelStatus,
  formatErrorDetail,
  freezingEnabled,
  notifyFinalFailure,
  reasonLabel,
  waitForRetry,
} from "./ui.js";
import { recordWeeklyUsage, weeklyUsageFromHeaders, weeklyUsageFromStreamEvent } from "./weekly-limit.js";

export function __setNonRetryableTuningForTests(maxAttempts: number, retryDelayMs: number): void {
  state.nonRetryableMaxAttempts = maxAttempts;
  state.nonRetryableRetryDelayMs = retryDelayMs;
}

export function __setProbeIntervalForTests(ms: number): void {
  state.probeIntervalMs = ms;
}

export function __configureFallbackModelsForTests(models: FallbackModel[], ctx?: ExtensionContext): void {
  state.fallbackModels = models;
  state.preferSameModel = false;
  state.probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS;
  state.sharedCtx = ctx;
  state.primaryModel = undefined;
  state.primaryThinkingLevel = undefined;
  state.manualModelOverride = undefined;
  state.manualModelOverrideReleased = false;
  state.rateLimitMemory.clear();
  state.nonRetryableFailureMemory.clear();
  state.ambientStatusCleanup?.();
  clearModelStatus();
}

function freshMessage(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function isExplicitAbortErrorEvent(event: AssistantMessageEvent, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (event.type !== "error") return false;
  return event.reason === "aborted" || event.error.stopReason === "aborted";
}

function responseErrorMessage(response: ProviderResponse): string {
  const headers = new Headers(response.headers);
  const waitMs = retryAfterHeaderMs(headers);
  return `HTTP ${response.status}${waitMs !== undefined ? ` retry-after-ms ${waitMs}` : ""}`;
}

function responseFingerprint(response: ProviderResponse): string {
  const headers = Object.entries(response.headers)
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([response.status, headers]);
}

function enrichError(errorMessage: string, observed: string | undefined): string {
  if (!observed || errorMessage.includes(observed)) return errorMessage;
  const currentHasTiming = parseRetryDelayMs(errorMessage) !== undefined;
  const observedHasTiming = parseRetryDelayMs(observed) !== undefined;
  if (!currentHasTiming && observedHasTiming) return `${observed}; Error: ${errorMessage}`;
  if (/(?:^|\D)[1-5]\d\d(?:\D|$)/.test(errorMessage)) return errorMessage;
  return `${observed}; Error: ${errorMessage}`;
}

function errorHttpMetadata(error: unknown): string | undefined {
  let current = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { status?: unknown; headers?: unknown; cause?: unknown };
    if (typeof record.status === "number") {
      let headers: Headers | undefined;
      try {
        if (record.headers instanceof Headers) headers = record.headers;
        else if (record.headers && typeof record.headers === "object") {
          headers = new Headers(record.headers as Record<string, string>);
        }
      } catch { /* malformed SDK headers */ }
      const waitMs = headers ? retryAfterHeaderMs(headers) : undefined;
      return `HTTP ${record.status}${waitMs !== undefined ? ` retry-after-ms ${waitMs}` : ""}`;
    }
    current = record.cause;
  }
  return undefined;
}

type AttemptHooks = Required<Pick<ModelsSimpleStreamOptions, "onPayload" | "onResponse" | "onProviderStreamEvent">>;

function attemptOptions(
  originalModel: Model<Api>,
  target: FallbackModel,
  options: ModelsSimpleStreamOptions | undefined,
  signal: AbortSignal | undefined,
  hooks: AttemptHooks,
): ModelsSimpleStreamOptions | undefined {
  const requestedLevel = target.reasoningEffort ?? state.primaryThinkingLevel;
  const sameModel = modelKey(originalModel) === modelKey(target.model);
  // Pi's session clamps before dispatch, but an extension-managed fallback
  // bypasses that step. Only omit reasoning when the target supports off.
  const level = requestedLevel !== undefined || !sameModel
    ? clampThinkingLevel(target.model, requestedLevel ?? "off")
    : undefined;
  const common = { ...(signal ? { signal } : {}), ...hooks };

  // Exact-model retries preserve every option. Any different model, including
  // one on the same provider, must resolve its own request-owned configuration.
  if (sameModel) {
    const exact = { ...options, ...common };
    if (level === "off") delete exact.reasoning;
    else if (level) exact.reasoning = level;
    return exact;
  }

  // Whitelist transport-neutral controls so credentials, headers, env,
  // provider-specific fields and the original model's transformHeaders closure
  // cannot leak to a fallback model.
  const neutral: ModelsSimpleStreamOptions = {
    signal,
    ...hooks,
    // Dispatch the host's hooks on freshly resolved TARGET headers. Do not
    // replay options.transformHeaders: arbitrary SDK callers may bind secrets.
    transformHeaders: fallbackHeaderTransform(),
    identity: options?.identity,
    cacheRetention: options?.cacheRetention,
    sessionId: options?.sessionId,
    timeoutMs: options?.timeoutMs,
    websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
    maxRetries: options?.maxRetries,
    maxRetryDelayMs: options?.maxRetryDelayMs,
    metadata: options?.metadata,
    temperature: options?.temperature,
    maxTokens: options?.maxTokens,
    thinkingBudgets: options?.thinkingBudgets,
    transport: options?.transport,
    reasoning: level === "off" ? undefined : level,
  };
  return Object.fromEntries(Object.entries(neutral).filter(([, value]) => value !== undefined)) as ModelsSimpleStreamOptions;
}

export function streamWithLimitsRetry(
  runtime: ModelRuntime,
  delegate: RuntimeStreamSimpleFn,
  model: Model<Api>,
  context: Context,
  options?: ModelsSimpleStreamOptions,
  ownerSignal?: AbortSignal,
  retryPeriod?: RetryPeriodTracker,
): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  const signal = options?.signal && ownerSignal
    ? AbortSignal.any([options.signal, ownerSignal])
    : options?.signal ?? ownerSignal;

  // A long-running agent task can make many LLM calls between tool calls.
  // Refresh here—not only in before_agent_start—so project settings edited
  // during that task take effect on the next LLM call without /reload.
  if (state.sharedCtx?.modelRegistry) loadFallbackSettings(state.sharedCtx);

  void (async () => {
    let committed = false;
    let finished = false;
    const allowFallback = fallbackEnabled() && isFallbackEligibleModel(model);
    let attempt: FallbackModel = allowFallback
      ? initialAttempt(model) ?? configuredAttempt(model)
      : { model, reasoningEffort: state.primaryThinkingLevel };
    const nonRetryableAttempts = new Map<string, number>();
    const triedModels = new Set<string>();
    let lastExhaustedFailure: string | undefined;
    let lastFailure: string | undefined;
    // Exhaustion is request-local when freezing or waiting is disabled. Every
    // selection, including invocation-time re-selection, must use the same exclusions.
    const exclusions = () => freezingEnabled() && state.waitingEnabled ? undefined : triedModels;
    const nextAttemptCandidate = (current: Model<Api>) => findAttemptCandidate(current, exclusions());
    const nextAvailableCandidate = (current: Model<Api>) => nextAttemptCandidate(current)?.entry;
    const earliestCandidateWakeup = (current: Model<Api>) => findCandidateWakeup(current, exclusions());
    let observedUserModelSelection = state.userModelSelectionGeneration;
    let forceAttemptAfterSkip = false;
    const releaseManualOverride = () => {
      // A stale failure must not revoke a newer choice, even of the same model.
      if (observedUserModelSelection === state.userModelSelectionGeneration
        && state.manualModelOverride
        && modelKey(state.manualModelOverride) === modelKey(attempt.model)) {
        state.manualModelOverride = undefined;
        state.manualModelOverrideReleased = true;
      }
    };

    const prepareAttemptForPi = async (): Promise<boolean> => {
      const originalKey = modelKey(model);
      const attemptKey = modelKey(attempt.model);
      if (attemptKey === originalKey) return true;
      const canSelect = (current: Model<Api> | undefined) => {
        if (!current) return true;
        const currentKey = modelKey(current);
        // Never undo a newer, unrelated user model selection. Pi deliberately
        // treats the resulting overflow as stale instead of compacting for it.
        return currentKey === originalKey || currentKey === attemptKey;
      };
      if (!canSelect(state.sharedCtx?.model)) return false;
      return switchPiModel(attempt, signal, canSelect);
    };

    const managedWait = async (
      reason: RetryReason,
      waitMs: number,
      error: string,
      counters?: { attempt: number; maxAttempts: number },
    ) => {
      // The selection may have happened after this attempt started but before
      // its failure reached us, when there was no active wait to wake.
      if (observedUserModelSelection !== state.userModelSelectionGeneration) return "skipped" as const;
      const outcome = await waitForRetry(reason, waitMs, signal, {
        periodId: retryPeriod?.periodId,
        model: attempt.model,
        error,
        events: retryPeriod?.events,
        ...(counters ?? {}),
        onEnd: (elapsedMs) => retryPeriod?.recordWait(elapsedMs),
      });
      forceAttemptAfterSkip = outcome === "skipped";
      return outcome;
    };

    const flush = (buffer: AssistantMessageEvent[]) => {
      for (const event of buffer) output.push(event);
      committed = true;
    };

    const pushAbort = (message: string) => {
      retryPeriod?.finalize();
      clearLivelinessStatus();
      if (!committed) {
        output.push({ type: "start", partial: freshMessage(attempt.model) });
        committed = true;
      }
      const error = freshMessage(attempt.model);
      error.stopReason = "aborted";
      error.errorMessage = message;
      output.push({ type: "error", reason: "aborted", error });
      finished = true;
      output.end();
    };

    while (true) {
      if (observedUserModelSelection !== state.userModelSelectionGeneration) {
        observedUserModelSelection = state.userModelSelectionGeneration;
        const selected = state.primaryModel ?? state.sharedCtx?.model;
        if (selected) {
          // Try the user's exact choice, not the first configured candidate.
          attempt = configuredAttempt(selected);
          forceAttemptAfterSkip = true;
          nonRetryableAttempts.clear();
          triedModels.clear();
          lastExhaustedFailure = undefined;
        }
      }

      if (signal?.aborted) {
        pushAbort("Operation aborted before provider attempt.");
        return;
      }

      // Selection is pure. Recheck and reserve synchronously after cancellation,
      // immediately before provider invocation (no await between here and delegate).
      let probe = false;
      if (allowFallback && (exclusions()?.has(modelKey(attempt.model)) || (!forceAttemptAfterSkip && blockedState(attempt.model)))) {
        const next = nextAttemptCandidate(attempt.model);
        if (!next) {
          if (!freezingEnabled() && lastExhaustedFailure) throw new Error(lastExhaustedFailure);
          const unavailable = unavailableCandidatesSummary(attempt.model, exclusions());
          if (!state.waitingEnabled) throw new Error(lastFailure ?? unavailable.message);
          const wakeup = earliestCandidateWakeup(attempt.model)!;
          const wait = await managedWait(unavailable.reason, Math.max(0, wakeup - Date.now()), unavailable.message);
          if (wait === "aborted" || signal?.aborted) {
            pushAbort("Request aborted while all fallback models were unavailable.");
            return;
          }
          continue;
        }
        attempt = next.entry;
        probe = next.probe;
      }
      forceAttemptAfterSkip = false;
      const availability = unavailabilitySnapshot(attempt.model);

      const buffer: AssistantMessageEvent[] = [];
      let retryable: RetryableError | undefined;
      let retryableErrorMessage = "";
      let retryableEvent: AssistantMessageEvent | undefined;
      let nonRetryableError: { message: string; event?: AssistantMessageEvent } | undefined;
      let observedHttpError: string | undefined;
      let providerPayloadReady = false;
      let providerRequestUrl: string | undefined;
      let nextObservedResponseId = 0;
      const observedProviderResponses: Array<{
        id: number;
        requestUrl?: string;
        fingerprint: string;
        response: ProviderResponse;
      }> = [];
      const priorOnPayload = options?.onPayload;
      const priorOnResponse = options?.onResponse;
      const priorOnProviderStreamEvent = options?.onProviderStreamEvent;
      const onProviderStreamEvent: AttemptHooks["onProviderStreamEvent"] = async (data, eventModel) => {
        recordWeeklyUsage(attempt.model, weeklyUsageFromStreamEvent(data));
        await priorOnProviderStreamEvent?.(data, eventModel);
      };
      const onPayload: ModelsSimpleStreamOptions["onPayload"] = async (payload, payloadModel) => {
        if (signal?.aborted) return undefined;
        const nextPayload = await priorOnPayload?.(payload, payloadModel);
        // Arm observation only after extension payload hooks finish, so nested
        // fetches inside those hooks cannot become the provider request.
        providerPayloadReady = true;
        return nextPayload;
      };
      const deliverObservedResponses = async (count = observedProviderResponses.length) => {
        const pending = observedProviderResponses.splice(0, count);
        for (const entry of pending) {
          if (signal?.aborted) return;
          await priorOnResponse?.(entry.response, attempt.model);
        }
      };
      const onResponse: ModelsSimpleStreamOptions["onResponse"] = async (response, responseModel) => {
        if (signal?.aborted) {
          observedProviderResponses.length = 0;
          return;
        }

        // Fetch observation precedes the adapter callback. Match the earliest
        // queued response with the same fingerprint: when repeated responses
        // share a status and headers, choosing the latest would duplicate the
        // first response and drop a later one.
        const fingerprint = responseFingerprint(response);
        const canonicalObservedIndex = observedProviderResponses.findIndex(
          (entry) => entry.fingerprint === fingerprint,
        );
        if (canonicalObservedIndex >= 0) {
          await deliverObservedResponses(canonicalObservedIndex);
          const canonicalObserved = observedProviderResponses.shift();
          if (canonicalObserved?.fingerprint !== fingerprint) {
            throw new Error("Provider response identity/order changed unexpectedly.");
          }
        } else {
          // The observer may be unavailable when another fetch owner supersedes
          // it. Preserve the adapter's canonical callback in that case.
          await deliverObservedResponses();
        }

        if (response.status >= 400) {
          observedHttpError = responseErrorMessage(response);
        } else {
          // A later canonical success supersedes hidden retry failures; never
          // use stale status metadata to classify a stream/parsing error.
          observedHttpError = undefined;
          recordWeeklyUsage(attempt.model, weeklyUsageFromHeaders(response.headers));
        }
        if (signal?.aborted) return;
        await priorOnResponse?.(response, responseModel);
        if (signal?.aborted) return;
        // Observe only: Pi retries temporary HTTP failures natively and parses
        // error bodies for overflow, abort, and provider-specific diagnostics.
        // Our retry policy applies only after the provider's terminal failure.
      };

      try {
        await withAttemptResponseObserver((response, requestUrl) => {
          if (!providerPayloadReady) return;
          const effectiveUrl = requestUrl ?? (response.url || undefined);
          if (providerRequestUrl === undefined) providerRequestUrl = effectiveUrl;
          else if (effectiveUrl !== undefined && effectiveUrl !== providerRequestUrl) return;

          const observed = {
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
          };
          observedProviderResponses.push({
            id: nextObservedResponseId++,
            requestUrl: effectiveUrl,
            fingerprint: responseFingerprint(observed),
            response: observed,
          });
          if (!response.ok) observedHttpError = responseErrorMessage(observed);
        }, async () => {
          if (signal?.aborted) {
            pushAbort("Operation aborted before provider invocation.");
            return;
          }
          const currentOptions = attemptOptions(model, attempt, options, signal, { onPayload, onResponse, onProviderStreamEvent });
          if (probe) markProbeAttempt(attempt.model);
          const attemptContext = retargetModelSection(context, model, attempt.model);
          const inner = delegate.call(runtime, attempt.model, attemptContext, currentOptions);
          for await (const event of inner) {
            if (signal?.aborted) {
              pushAbort("Request aborted before processing provider output.");
              return;
            }

            if (!committed) {
              if (event.type === "error") {
                const errMsg = enrichError(event.error.errorMessage ?? "", observedHttpError);
                if (isExplicitAbortErrorEvent(event, signal)) {
                  if (buffer.length > 0) flush(buffer);
                  pushAbort(errMsg || "Operation aborted");
                  return;
                }
                const surfacedEvent = errMsg === (event.error.errorMessage ?? "")
                  ? event
                  : { ...event, error: { ...event.error, errorMessage: errMsg } };
                // Pi owns context-overflow recovery. Use Pi's canonical detector
                // before this extension's message heuristics so mixed transport/
                // abort wording cannot hide a real overflow from the host.
                if (isContextOverflow(surfacedEvent.error, attempt.model.contextWindow)) {
                  // If this request had already moved to a fallback attempt,
                  // commit that attempted model when safe. Pi intentionally
                  // ignores overflow errors from a non-current model.
                  await prepareAttemptForPi();
                  if (signal?.aborted) {
                    pushAbort("Request aborted while switching model for context-overflow recovery.");
                    return;
                  }
                  retryPeriod?.finalize();
                  clearLivelinessStatus();
                  if (buffer.length > 0) flush(buffer);
                  else {
                    output.push({ type: "start", partial: freshMessage(attempt.model) });
                    committed = true;
                  }
                  output.push(surfacedEvent);
                  finished = true;
                  output.end();
                  return;
                }
                if (isAbortMessage(errMsg)) {
                  if (buffer.length > 0) flush(buffer);
                  pushAbort(errMsg || "Operation aborted");
                  return;
                }
                retryable = getRetryableError(errMsg);
                if (retryable) {
                  retryableErrorMessage = errMsg;
                  retryableEvent = surfacedEvent;
                } else nonRetryableError = { message: errMsg, event: surfacedEvent };
                break;
              }

              if (event.type === "start") {
                buffer.push(event);
                continue;
              }

              if (allowFallback) {
                if (signal?.aborted) {
                  pushAbort("Request aborted before switching model.");
                  return;
                }
                // This model just produced real output: it is usable again, so
                // drop any remembered limit/freeze that would otherwise keep
                // sending later requests to a lower-priority model.
                clearUnavailability(attempt.model, availability);
                await prepareAttemptForPi();
                if (signal?.aborted) {
                  pushAbort("Request aborted while switching model.");
                  return;
                }
              }
              if (buffer.length > 0) flush(buffer);
              else {
                output.push({ type: "start", partial: freshMessage(attempt.model) });
                committed = true;
              }
              if (event.type === "done") {
                retryPeriod?.finalize();
                clearLivelinessStatus();
              }
              output.push(event);
              if (event.type === "done") {
                finished = true;
                output.end();
                return;
              }
              continue;
            }

            if (event.type === "error") {
              if (event.reason !== "aborted") releaseManualOverride();
              retryPeriod?.recordReason(event.error.errorMessage ?? "Provider stream error");
            }
            if (event.type === "done" || event.type === "error") {
              retryPeriod?.finalize();
              clearLivelinessStatus();
            }
            output.push(event);
            if (event.type === "done" || event.type === "error") {
              finished = true;
              output.end();
              return;
            }
          }
        });
        try {
          await deliverObservedResponses();
        } catch (responseError) {
          // A terminal provider event has already been surfaced. Observer
          // callback failures must not start a hidden retry behind that event.
          if (finished) return;
          throw responseError;
        }
        if (finished) return;
      } catch (caught) {
        let err = caught;
        const caughtMessage = errorMessageWithCauses(caught);
        const caughtAssistant = freshMessage(attempt.model);
        caughtAssistant.stopReason = "error";
        caughtAssistant.errorMessage = caughtMessage;
        const caughtIsOverflow = isContextOverflow(caughtAssistant, attempt.model.contextWindow);
        if (caughtIsOverflow) {
          // Response callbacks are observational here. Never let a slow or
          // failing callback delay a provider overflow from reaching Pi.
          void deliverObservedResponses().catch(() => undefined);
        } else {
          try {
            await deliverObservedResponses();
          } catch (responseError) {
            err = responseError;
          }
        }
        const errMsg = enrichError(errorMessageWithCauses(err), observedHttpError ?? errorHttpMetadata(err));
        const explicitlyAborted = Boolean(signal?.aborted);
        const error = freshMessage(attempt.model);
        error.stopReason = "error";
        error.errorMessage = errMsg;
        // Synchronous provider throws do not include an AssistantMessage event,
        // so build the same terminal shape Pi receives and apply Pi's detector
        // before classifying network or message-based abort heuristics.
        if (!explicitlyAborted && isContextOverflow(error, attempt.model.contextWindow)) {
          await prepareAttemptForPi();
          if (signal?.aborted) {
            pushAbort("Request aborted while switching model for context-overflow recovery.");
            return;
          }
          retryPeriod?.finalize();
          clearLivelinessStatus();
          if (!committed) {
            if (buffer.length > 0) flush(buffer);
            else {
              output.push({ type: "start", partial: freshMessage(attempt.model) });
              committed = true;
            }
          }
          output.push({ type: "error", reason: "error", error });
          finished = true;
          output.end();
          return;
        }
        const aborted = explicitlyAborted || isAbortMessage(errMsg);
        retryable = aborted ? undefined : getRetryableError(errMsg);
        if (retryable) retryableErrorMessage = errMsg;
        else if (aborted) {
          pushAbort(errMsg || "Operation aborted");
          return;
        } else {
          nonRetryableError = { message: errMsg };
        }
      }

      if (signal?.aborted) {
        pushAbort("Request aborted before retry or fallback handling.");
        return;
      }

      lastFailure = retryableErrorMessage || nonRetryableError?.message || lastFailure;

      // A superseded attempt cannot freeze or limit the user's newer choice.
      if (observedUserModelSelection !== state.userModelSelectionGeneration) continue;
      releaseManualOverride();

      if (probe && !committed) {
        // A probe is exactly one request, regardless of HTTP/network/unknown
        // classification. Abort and context overflow have already terminated.
        const failure = retryableErrorMessage || nonRetryableError?.message || "Provider stream ended without a terminal event.";
        if (retryable || freezingEnabled()) {
          if (retryable) rememberRateLimit(attempt.model, retryable, failure, true);
          else rememberNonRetryableFailure(attempt.model, failure, true);
          retryPeriod?.recordImmediateRetry(failure);
          attempt = nextAvailableCandidate(attempt.model) ?? attempt;
          continue;
        }
        // No-freeze mode still postpones the next probe of existing evidence,
        // but unknown probe failures exhaust this candidate for this request.
        postponeProbe(attempt.model);
      }

      const emitFailure = (failureMessage: string, failureEvent?: AssistantMessageEvent) => {
        retryPeriod?.recordReason(failureMessage);
        retryPeriod?.finalize();
        // No further wait/retry is planned: this is the only error surfaced
        // to non-interactive hosts for this request.
        notifyFinalFailure(
          `${formatModel(attempt.model)} failed and pi-limits-wait is not retrying: ${formatErrorDetail(failureMessage, Number.MAX_SAFE_INTEGER)}`,
          failureMessage,
        );
        if (!committed) {
          if (buffer.length > 0) flush(buffer);
          else {
            output.push({ type: "start", partial: freshMessage(attempt.model) });
            committed = true;
          }
        }
        if (failureEvent) output.push(failureEvent);
        else {
          const error = freshMessage(attempt.model);
          error.stopReason = "error";
          error.errorMessage = failureMessage;
          output.push({ type: "error", reason: "error", error });
        }
        output.end();
      };

      if (!retryable) {
        const failureMessage = nonRetryableError?.message ?? "Provider stream ended without a terminal event.";

        if (!committed) {
          const key = modelKey(attempt.model);
          const attempts = (nonRetryableAttempts.get(key) ?? 0) + 1;
          nonRetryableAttempts.set(key, attempts);
          if (!probe && state.waitingEnabled && attempts < state.nonRetryableMaxAttempts) {
            notifyRetryingAfterError(attempt.model, state.nonRetryableRetryDelayMs, failureMessage);
            retryPeriod?.beginRetry(failureMessage);
            const wait = await managedWait("retry", state.nonRetryableRetryDelayMs, failureMessage, {
              attempt: attempts,
              maxAttempts: state.nonRetryableMaxAttempts,
            });
            if (wait === "aborted" || signal?.aborted) {
              pushAbort("Request aborted while retrying after error.");
              return;
            }
            retryPeriod?.completeRetry();
            continue;
          }

          triedModels.add(key);
          lastExhaustedFailure = failureMessage;
          if (allowFallback) {
            if (freezingEnabled()) {
              rememberNonRetryableFailure(attempt.model, failureMessage);
              const next = nextAvailableCandidate(attempt.model);
              if (next) {
                retryPeriod?.recordImmediateRetry(failureMessage);
                attempt = next;
                continue;
              }
              const wakeup = state.waitingEnabled ? earliestCandidateWakeup(attempt.model) : undefined;
              if (wakeup) {
                retryPeriod?.beginRetry(failureMessage);
                const wait = await managedWait("model-frozen", Math.max(0, wakeup - Date.now()), failureMessage);
                if (wait === "aborted" || signal?.aborted) {
                  pushAbort("Request aborted while all fallback models were frozen.");
                  return;
                }
                retryPeriod?.completeRetry();
                attempt = nextAvailableCandidate(attempt.model)
                  ?? configuredAttempt(getPrimaryModel(attempt.model));
                continue;
              }
            } else {
              const next = nextAvailableCandidate(attempt.model);
              if (next) {
                retryPeriod?.recordImmediateRetry(failureMessage);
                attempt = next;
                continue;
              }
            }
          }
        }
        emitFailure(failureMessage, nonRetryableError?.event);
        return;
      }

      if (!state.waitingEnabled) {
        // Waiting is off: move on to the next usable model now, or surface the error.
        if (allowFallback) {
          if (retryable.reason !== "network") rememberRateLimit(attempt.model, retryable, retryableErrorMessage, true);
          triedModels.add(modelKey(attempt.model));
          const next = nextAvailableCandidate(attempt.model);
          if (next) {
            retryPeriod?.recordImmediateRetry(retryableErrorMessage);
            attempt = next;
            continue;
          }
        }
        emitFailure(retryableErrorMessage, retryableEvent);
        return;
      }

      if (allowFallback) {
        if (retryable.reason === "network") {
          notifyRetryableError(attempt.model, retryable, retryableErrorMessage);
          retryPeriod?.beginRetry(retryableErrorMessage);
          const wait = await managedWait(retryable.reason, retryable.waitMs, retryableErrorMessage);
          if (wait === "aborted" || signal?.aborted) {
            pushAbort(`Request aborted during ${reasonLabel(retryable.reason).toLowerCase()} wait.`);
            return;
          }
          retryPeriod?.completeRetry();
          continue;
        }

        rememberRateLimit(attempt.model, retryable, retryableErrorMessage);
        const next = nextAvailableCandidate(attempt.model);
        if (next) {
          retryPeriod?.recordImmediateRetry(retryableErrorMessage);
          attempt = next;
          continue;
        }
        const wakeup = earliestCandidateWakeup(attempt.model);
        const waitMs = wakeup ? Math.max(0, wakeup - Date.now()) : retryable.waitMs;
        retryPeriod?.beginRetry(retryableErrorMessage);
        const wait = await managedWait(retryable.reason, waitMs, retryableErrorMessage);
        if (wait === "aborted" || signal?.aborted) {
          pushAbort(`Request aborted during ${reasonLabel(retryable.reason).toLowerCase()} wait.`);
          return;
        }
        retryPeriod?.completeRetry();
        attempt = nextAvailableCandidate(attempt.model)
          ?? configuredAttempt(getPrimaryModel(attempt.model));
        continue;
      }

      notifyRetryableError(attempt.model, retryable, retryableErrorMessage);
      retryPeriod?.beginRetry(retryableErrorMessage);
      const wait = await managedWait(retryable.reason, retryable.waitMs, retryableErrorMessage);
      if (wait === "aborted" || signal?.aborted) {
        pushAbort(`Request aborted during ${reasonLabel(retryable.reason).toLowerCase()} wait.`);
        return;
      }
      retryPeriod?.completeRetry();
    }
  })().catch((error) => {
    retryPeriod?.recordReason(errorMessageWithCauses(error));
    retryPeriod?.finalize();
    const failure = freshMessage(model);
    failure.stopReason = signal?.aborted ? "aborted" : "error";
    if (failure.stopReason === "error") {
      notifyFinalFailure(
        `${formatModel(model)} failed and pi-limits-wait is not retrying: ${formatErrorDetail(errorMessageWithCauses(error), Number.MAX_SAFE_INTEGER)}`,
        errorMessageWithCauses(error),
      );
    } else clearLivelinessStatus();
    failure.errorMessage = errorMessageWithCauses(error);
    output.push({ type: "start", partial: freshMessage(model) });
    output.push({ type: "error", reason: failure.stopReason, error: failure });
    output.end();
  });

  return output;
}

export const streamWithRateLimitRetry = streamWithLimitsRetry;

// The extension factory is not given its ModelRuntime, so a WeakMap cannot
// transfer/abort ownership at /reload time before another call enters a given
// runtime. Pi has one active session runtime per process; use one process owner
// and abort it eagerly when the next extension instance takes over.
const INTERCEPTION_SYMBOL = Symbol.for("oira666.pi-limits-wait.ModelRuntime.streamSimple.v1");
type InterceptionHandler = (
  runtime: ModelRuntime,
  model: Model<Api>,
  context: Context,
  options: ModelsSimpleStreamOptions | undefined,
  delegate: RuntimeStreamSimpleFn,
) => AssistantMessageEventStream;
interface InterceptionSlot {
  owner?: object;
  abortOwner?: () => void;
  handler?: InterceptionHandler;
  previous: RuntimeStreamSimpleFn;
  wrapper: RuntimeStreamSimpleFn;
}
type InterceptablePrototype = ModelRuntime & { [INTERCEPTION_SYMBOL]?: InterceptionSlot };

/**
 * Deactivate the currently installed retry handler, if any. This is used by
 * the all-waiting kill switch so reloading from an enabled extension instance
 * cannot leave its process-wide interception active.
 */
export function disableModelRuntimeInterception(): void {
  const prototype = ModelRuntime.prototype as InterceptablePrototype;
  const slot = prototype[INTERCEPTION_SYMBOL];
  if (!slot || prototype.streamSimple !== slot.wrapper) return;

  const abortOwner = slot.abortOwner;
  slot.owner = undefined;
  slot.abortOwner = undefined;
  slot.handler = undefined;
  abortOwner?.();
}

/** Install one stable, reload-safe process-wide trampoline. */
export function installModelRuntimeInterception(
  createRetryPeriod?: () => RetryPeriodTracker,
): () => boolean {
  installHeaderDispatch();
  const prototype = ModelRuntime.prototype as InterceptablePrototype;
  const owner = {};
  const controller = new AbortController();
  let slot = prototype[INTERCEPTION_SYMBOL];

  const handler: InterceptionHandler = (runtime, model, context, options, delegate) => {
    let retryPeriod: RetryPeriodTracker | undefined;
    try { retryPeriod = createRetryPeriod?.(); } catch { /* summary tracking is observational */ }
    return streamWithLimitsRetry(runtime, delegate, model, context, options, controller.signal, retryPeriod);
  };

  if (slot && prototype.streamSimple === slot.wrapper) {
    const previousAbort = slot.abortOwner;
    slot.owner = owner;
    slot.abortOwner = () => controller.abort();
    slot.handler = handler;
    // Publish the new owner before abort telemetry can re-enter interception.
    previousAbort?.();
  } else {
    const previousAbort = slot?.abortOwner;
    if (slot) {
      slot.owner = undefined;
      slot.abortOwner = undefined;
      slot.handler = undefined;
    }
    const previous = prototype.streamSimple as RuntimeStreamSimpleFn;
    const newSlot = {} as InterceptionSlot;
    newSlot.previous = previous;
    newSlot.wrapper = function (model, context, options) {
      const active = newSlot.handler;
      return active
        ? active(this, model, context, options, newSlot.previous)
        : newSlot.previous.call(this, model, context, options);
    };
    newSlot.owner = owner;
    newSlot.abortOwner = () => controller.abort();
    newSlot.handler = handler;
    slot = newSlot;
    Object.defineProperty(prototype, INTERCEPTION_SYMBOL, {
      configurable: true,
      value: slot,
    });
    prototype.streamSimple = slot.wrapper;
    previousAbort?.();
  }

  return () => {
    if (slot?.owner !== owner) return false;
    const abortOwner = slot.abortOwner;
    slot.owner = undefined;
    slot.abortOwner = undefined;
    slot.handler = undefined;
    abortOwner?.();
    // A re-entrant install during abort owns the shared slot now.
    return slot.owner === undefined;
  };
}
