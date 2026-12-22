import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInternalSyntheticModel, modelKey } from "./models.js";
import { sanitiseAnthropicPayloadSystem } from "./prompt.js";
import { RetrySummaryCoordinator } from "./retry-summary.js";
import { loadFallbackSettings } from "./settings.js";
import { allWaitingDisabled, installWaitRetryEditor, loadUnknownErrorRetrySettings } from "./ui.js";
import { consumeExpectedModelSelection, state } from "./state.js";
import { disableModelRuntimeInterception, installModelRuntimeInterception } from "./stream.js";

export { sanitiseAnthropicPayloadSystem, sanitiseSystemPrompt } from "./prompt.js";
export {
  getRetryableError,
  isAuthenticationRefreshError,
  isRateLimitError,
  isServerOverloadedError,
  isTransientNetworkError,
  parseRetryDelayMs,
  rateLimitWaitMs,
  retryAfterHeaderMs,
} from "./retry-errors.js";
export {
  __readFallbackSettingsForTests,
  configFileCandidates,
  parseProbeIntervalSeconds,
  readFallbackSettings,
} from "./settings.js";
export {
  blockedState,
  candidateOrder,
  earliestCandidateWakeup,
  initialAttempt,
  isModelBlocked,
  nextAttemptCandidate,
  nextAvailableCandidate,
  probeIntervalMs,
} from "./models.js";
export {
  __createRetrySummaryCoordinatorForTests,
  LIMITS_WAIT_ENTRY_TYPE,
  RetrySummaryCoordinator,
} from "./retry-summary.js";
export {
  LIMITS_WAIT_EVENT_CHANNEL,
} from "./telemetry.js";
export {
  CONTROL_FILE_ENV_VAR,
  EXTENSION_VERSION,
  LIVELINESS_JSON_STATUS_KEY,
  LIVELINESS_JSON_VERSION,
  LIVELINESS_STATUS_KEY,
  PROBE_INTERVAL_ENV_VAR,
  STATUS_JSON_ENV_VAR,
} from "./constants.js";
export {
  clearStatusJson,
  controlFilePath,
  publishStatusJson,
  statusJsonEnabled,
  statusPayload,
} from "./status-json.js";
export type {
  LimitsWaitStatusContext,
  LimitsWaitStatusEvent,
  LimitsWaitStatusPayload,
} from "./status-json.js";
export type {
  LimitsWaitEndEventPayload,
  LimitsWaitEventPayload,
  LimitsWaitModel,
  LimitsWaitOutcome,
  LimitsWaitStartEventPayload,
  LimitsWaitWaitEndPayload,
  LimitsWaitWaitEventPayload,
  LimitsWaitWaitOutcome,
  LimitsWaitWaitStartPayload,
} from "./telemetry.js";
export type { LimitsWaitSessionEntryData } from "./retry-summary.js";
export {
  __configureFallbackModelsForTests,
  __setNonRetryableTuningForTests,
  __setProbeIntervalForTests,
  disableModelRuntimeInterception,
  installModelRuntimeInterception,
  streamWithLimitsRetry,
  streamWithRateLimitRetry,
} from "./stream.js";
export {
  allWaitingDisabled,
  clearLivelinessStatus,
  configuredProbeIntervalMs,
  freezingEnabled,
  isNonInteractiveHost,
  loadUnknownErrorRetrySettings,
  notifyFinalFailure,
  notifyLiveliness,
  waitForRateLimit,
  waitForRetry,
} from "./ui.js";
export type { FallbackModel } from "./types.js";

export default function (pi: ExtensionAPI) {
  // Current pi-ai inserts the Claude Code identity as the first system block
  // for Anthropic OAuth. Use that exact shape to guard sanitisation of the
  // initial prompt and later system updates, which repeat the identity.
  // Authentication, initial identity insertion, and headers remain runtime-owned.
  pi.on("before_provider_request", (event) => sanitiseAnthropicPayloadSystem(event.payload));

  // Keep prompt sanitisation and the runtime's normal Anthropic header path,
  // but install no retry/error interception or retry-related lifecycle hooks.
  if (allWaitingDisabled()) {
    disableModelRuntimeInterception();
    return;
  }

  state.extensionApi = pi;
  loadUnknownErrorRetrySettings();
  const retrySummaries = new RetrySummaryCoordinator(pi);
  const releaseInterception = installModelRuntimeInterception(() => retrySummaries.createStream());

  // Background refreshes must not enter foreground retry/fallback logic.
  pi.on("cache_warming_decision", () => ({ action: "stop" }));

  pi.on("session_start", (event, ctx) => {
    state.sharedCtx = ctx;
    installWaitRetryEditor(ctx, event.reason);
  });

  pi.on("thinking_level_select", (event, ctx) => {
    const model = ctx.model;
    if (!model || isInternalSyntheticModel(model)) return;
    // Pi can change the level before model_select, then we apply the target level.
    if (state.expectedModelSelections.has(modelKey(model)) || event.level === state.automaticThinkingLevel) return;
    // Another extension can delay delivery until Pi has already moved on.
    if (event.level !== pi.getThinkingLevel()) return;
    state.automaticThinkingLevel = undefined;
    state.primaryThinkingLevel = event.level;
    state.userThinkingModelId = model.id;
  });

  pi.on("model_select", (event, ctx) => {
    state.sharedCtx = ctx;
    if (consumeExpectedModelSelection(event.model)) {
      state.automaticThinkingLevel = pi.getThinkingLevel();
      return;
    }
    if (isInternalSyntheticModel(event.model)) return;
    state.primaryModel = event.model;
    state.manualModelOverride = event.source === "restore" ? undefined : event.model;
    state.manualModelOverrideReleased = false;
    // An explicit choice deserves a fresh attempt, even if previously blocked.
    if (state.manualModelOverride) {
      state.rateLimitMemory.delete(modelKey(event.model));
      state.nonRetryableFailureMemory.delete(modelKey(event.model));
    }
    state.primaryThinkingLevel = pi.getThinkingLevel();
    state.automaticThinkingLevel = undefined;
    state.userThinkingModelId = state.manualModelOverride?.id;
    state.userModelSelectionGeneration++;
    // A user-selected model takes precedence over a pending retry. Wake every
    // wait so its stream can adopt the new primary model immediately.
    for (const skip of [...state.activeWaitSkips]) skip();
  });

  pi.on("before_agent_start", (_event, ctx) => {
    state.sharedCtx = ctx;
    if (!state.primaryModel && ctx.model && !isInternalSyntheticModel(ctx.model)) state.primaryModel = ctx.model;
    state.primaryThinkingLevel ??= pi.getThinkingLevel();
    loadFallbackSettings(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    state.sharedCtx = ctx;
  });

  // turn_end runs after Pi has persisted the assistant turn, so these custom
  // entries remain durable transcript metadata without entering LLM context.
  pi.on("turn_end", () => {
    retrySummaries.flush();
  });

  pi.on("agent_end", () => {
    retrySummaries.finalizeAndFlush();
  });

  pi.on("session_shutdown", () => {
    // An old extension instance must not disable or clear state owned by a
    // newer /reload instance.
    const ownsInterception = releaseInterception();
    retrySummaries.finalizeAndFlush();
    if (!ownsInterception) return;
    state.ambientStatusCleanup?.();
    state.modelStatusCleanup?.();
    state.expectedModelSelections.clear();
    state.activeWaitSkips.clear();
    state.sharedCtx = undefined;
    state.extensionApi = undefined;
  });
}
