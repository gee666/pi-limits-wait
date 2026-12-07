import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { mock } from "node:test";
import { join } from "node:path";
import { ExtensionRunner, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  isContextOverflow,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import limitsWaitExtension, {
  __configureFallbackModelsForTests,
  __readFallbackSettingsForTests,
  __setNonRetryableTuningForTests,
  __setProbeIntervalForTests,
  allWaitingDisabled,
  blockedState,
  candidateOrder,
  initialAttempt,
  configuredProbeIntervalMs,
  earliestCandidateWakeup,
  isModelBlocked,
  nextAttemptCandidate,
  parseProbeIntervalSeconds,
  probeIntervalMs,
  freezingEnabled,
  getRetryableError,
  installModelRuntimeInterception,
  isAuthenticationRefreshError,
  isRateLimitError,
  isServerOverloadedError,
  isTransientNetworkError,
  LIMITS_WAIT_ENTRY_TYPE,
  LIMITS_WAIT_EVENT_CHANNEL,
  loadUnknownErrorRetrySettings,
  retryAfterHeaderMs,
  sanitiseAnthropicPayloadSystem,
  sanitiseSystemPrompt,
  streamWithLimitsRetry,
  waitForRateLimit,
  waitForRetry,
  notifyFinalFailure,
  clearStatusJson,
  EXTENSION_VERSION,
  publishStatusJson,
  statusPayload,
  LIVELINESS_JSON_STATUS_KEY,
  LIVELINESS_STATUS_KEY,
  type LimitsWaitStatusContext,
  type LimitsWaitStatusPayload,
} from "../index.js";
import { DEFAULT_UNKNOWN_ERROR_MAX_RETRIES } from "../constants.js";
const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as { version: string }).version;
import { isSkipToken } from "../status-json.js";
import type { RateLimitMemory, RuntimeStreamSimpleFn } from "../types.js";
import { withAttemptResponseObserver } from "../response-observer.js";
import { loadFallbackSettings } from "../settings.js";
import { consumeExpectedModelSelection, expectModelSelection, state } from "../state.js";
import { claimControlFile, createSerializedAsyncRunner } from "../ui.js";
import { fallbackHeaderTransform, installHeaderDispatch } from "../header-dispatch.js";

const testTmpRoot = fileURLToPath(new URL("../../tmp/", import.meta.url));
mkdirSync(testTmpRoot, { recursive: true });
// Never read the developer's global or agent limits-wait settings.
const isolatedSettingsRoot = mkdtempSync(join(testTmpRoot, "limits-wait-isolated-"));
process.env.HOME = join(isolatedSettingsRoot, "home");
process.env.PI_CODING_AGENT_DIR = join(isolatedSettingsRoot, "agent");

let passed = 0;
let failed = 0;
function ok(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    console.log(`  ✅  ${label}`);
    passed++;
  } else {
    console.error(`  ❌  ${label}${detail ? `  →  ${detail}` : ""}`);
    failed++;
  }
}
function section(title: string): void {
  console.log(`\n── ${title} ${"─".repeat(Math.max(0, 60 - title.length))}`);
}

function message(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant" as const,
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}
function startEvent(model: Model<Api>): AssistantMessageEvent {
  return { type: "start", partial: message(model) };
}
function errorEvent(model: Model<Api>, text: string): AssistantMessageEvent {
  return { type: "error", reason: "error", error: { ...message(model), stopReason: "error", errorMessage: text } };
}
function doneEvent(model: Model<Api>): AssistantMessageEvent {
  return { type: "done", reason: "stop", message: message(model) };
}
function textEvent(model: Model<Api>): AssistantMessageEvent {
  return { type: "text_start", contentIndex: 0, partial: { ...message(model), content: [{ type: "text", text: "" }] } };
}
function streamFrom(events: AssistantMessageEvent[]) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    for (const event of events) stream.push(event);
    stream.end();
  });
  return stream;
}
async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
function endsAborted(events: AssistantMessageEvent[]): boolean {
  const last = events.at(-1);
  return last?.type === "error" && last.reason === "aborted";
}

section("prompt sanitisation");
{
  const raw = [
    "You are pi, a coding agent.",
    "Keep this useful instruction.",
    "Internal docs mention @earendil-works/pi-coding-agent and should be removed.",
  ].join("\n\n");
  const sanitised = sanitiseSystemPrompt(raw);
  ok("removes Pi identity and internal paths", !sanitised.includes("You are pi") && !sanitised.includes("pi-coding-agent"));
  ok("keeps unrelated instructions", sanitised.includes("Keep this useful instruction."));
}
{
  const identity = { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } };
  const payload = { model: "claude", system: [identity, { type: "text", text: "You are pi, a coding agent.\n\nKeep this.", cache_control: { type: "ephemeral" } }] };
  const result = sanitiseAnthropicPayloadSystem(payload) as typeof payload;
  ok("recognises the current Pi OAuth first identity block", result !== payload && result.system[0] === identity);
  ok("sanitises only following host blocks", !result.system[1]!.text.includes("You are pi") && result.system[1]!.text.includes("Keep this"));
  const laterIdentity = { system: [{ type: "text", text: "ordinary" }, identity] };
  ok("does not use a later identity mention as OAuth proof", sanitiseAnthropicPayloadSystem(laterIdentity) === laterIdentity);
  const approximate = { system: [{ type: "text", text: `${identity.text} Extra user text` }, { type: "text", text: "You are pi" }] };
  ok("requires the exact Pi-generated identity block", sanitiseAnthropicPayloadSystem(approximate) === approximate);
  const apiKeyShape = { system: [{ type: "text", text: "pi-coding-agent docs" }] };
  ok("leaves API-key/non-OAuth payload shape untouched", sanitiseAnthropicPayloadSystem(apiKeyShape) === apiKeyShape);
}

{
  const identity = { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." };
  const piText = "You are an expert coding assistant operating inside pi, a coding agent harness.\n\nKeep this update.";
  const user = { role: "user", content: piText };
  const assistant = { role: "assistant", content: [{ type: "text", text: piText }] };
  const toolBlock = { type: "tool_addition", tool: { name: "read" } };
  const toolOnly = { role: "system", content: [toolBlock] };
  const payload = {
    system: [identity],
    messages: [
      user, assistant, toolOnly,
      { role: "system", content: piText },
      { role: "system", content: [
        toolBlock,
        { type: "text", text: piText, cache_control: { type: "ephemeral" } },
        { type: "text", text: "You are pi, a coding agent." },
      ] },
      { role: "system", content: [{ type: "text", text: "pi-coding-agent docs" }] },
    ],
  };
  const before = JSON.stringify(payload);
  const result = sanitiseAnthropicPayloadSystem(payload) as any;
  ok("later updates preserve the initial identity", result.system[0] === identity);
  ok("leaves user, assistant, and tool-only messages untouched", result.messages[0] === user && result.messages[1] === assistant && result.messages[2] === toolOnly);
  ok("sanitises string system updates and adds identity", result.messages[3].content.startsWith(identity.text) && !result.messages[3].content.includes("operating inside pi") && result.messages[3].content.includes("Keep this update."));
  const blocks = result.messages[4].content;
  ok("sanitises block updates and removes emptied text blocks", blocks.length === 2 && blocks[1].text.startsWith(identity.text) && !blocks[1].text.includes("operating inside pi"));
  ok("preserves tool blocks and text block metadata", blocks[0] === toolBlock && blocks[1].cache_control.type === "ephemeral");
  ok("identity remains when all update instructions are removed", result.messages[5].content[0].text === identity.text);
  ok("prompt sanitisation does not mutate input", JSON.stringify(payload) === before);
  ok("later system sanitisation is idempotent", sanitiseAnthropicPayloadSystem(result) === result);
  const apiKey = { ...payload, system: [{ type: "text", text: "ordinary prompt" }] };
  ok("later updates without OAuth identity remain untouched", sanitiseAnthropicPayloadSystem(apiKey) === apiKey);
}

section("retry classification");
ok("detects 429", isRateLimitError("HTTP 429 Too Many Requests"));
ok("detects overload", isServerOverloadedError("server_is_overloaded"));
ok("detects refresh-style 401", isAuthenticationRefreshError('401 {"type":"authentication_error","message":"Invalid authentication credentials"}'));
ok("detects network timeout", isTransientNetworkError("UND_ERR_HEADERS_TIMEOUT"));
ok("classifies explicit network retry", getRetryableError("fetch failed retry-after 0.01")?.reason === "network");
for (const message of ["Connection closed", "read ECONNRESET", "write EPIPE", "socket ETIMEDOUT"]) {
  ok(`classifies Pi 1.6 transport failure as network: ${message}`, getRetryableError(message)?.reason === "network");
}
ok("classifies Codex abnormal WebSocket closure as network", getRetryableError("WebSocket closed 1006 Connection ended")?.reason === "network");
ok("classifies abnormal WebSocket closure without a reason as network", getRetryableError("WebSocket closed 1006")?.reason === "network");
ok("classifies connection-ended transport failures as network", getRetryableError("Connection ended")?.reason === "network");
ok("does not classify WebSocket policy rejection as transient", !isTransientNetworkError("WebSocket closed 1008 Policy violation"));
{
  const headers = new Headers({ "retry-after": "0.01" });
  ok("reads retry-after response header", retryAfterHeaderMs(headers) === 10);
}

section("settings and waits");
ok("preserves the unknown-error retry default", DEFAULT_UNKNOWN_ERROR_MAX_RETRIES === 999_999);
{
  const previous = process.env.PI_LIMITS_WAIT_FREEZING_ENABLED;
  process.env.PI_LIMITS_WAIT_FREEZING_ENABLED = "false";
  ok("freezing environment switch works", !freezingEnabled());
  if (previous === undefined) delete process.env.PI_LIMITS_WAIT_FREEZING_ENABLED;
  else process.env.PI_LIMITS_WAIT_FREEZING_ENABLED = previous;
}
{
  const previous = process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING;
  process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING = "true";
  ok("all-waiting environment switch works", allWaitingDisabled());
  if (previous === undefined) delete process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING;
  else process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING = previous;
}
{
  const previous = {
    waiting: process.env.PI_LIMITS_WAIT_DEFAULT_WAITING,
    maxRetry: process.env.PI_LIMITS_WAIT_MAX_RETRY,
    interval: process.env.PI_LIMITS_WAIT_RETRY_INTERVAL,
  };
  process.env.PI_LIMITS_WAIT_DEFAULT_WAITING = "false";
  process.env.PI_LIMITS_WAIT_MAX_RETRY = "7";
  process.env.PI_LIMITS_WAIT_RETRY_INTERVAL = "2";
  loadUnknownErrorRetrySettings();
  ok("unknown-error retry environment settings work", !state.waitingEnabled && state.nonRetryableMaxAttempts === 8 && state.nonRetryableRetryDelayMs === 2_000);
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key === "waiting" ? "PI_LIMITS_WAIT_DEFAULT_WAITING" : key === "maxRetry" ? "PI_LIMITS_WAIT_MAX_RETRY" : "PI_LIMITS_WAIT_RETRY_INTERVAL"];
    else process.env[key === "waiting" ? "PI_LIMITS_WAIT_DEFAULT_WAITING" : key === "maxRetry" ? "PI_LIMITS_WAIT_MAX_RETRY" : "PI_LIMITS_WAIT_RETRY_INTERVAL"] = value;
  }
  loadUnknownErrorRetrySettings();
}
{
  const controller = new AbortController();
  controller.abort();
  ok("pre-aborted wait resolves immediately", await waitForRateLimit(60_000, controller.signal) === "aborted");
}
{
  const previousCtx = state.sharedCtx;
  let subscribedToRawInput = false;
  state.sharedCtx = {
    mode: "tui",
    ui: {
      onTerminalInput: () => {
        subscribedToRawInput = true;
        return () => undefined;
      },
      setWorkingMessage: () => undefined,
    },
  } as unknown as ExtensionContext;
  const commandWait = await waitForRateLimit(5);
  ok(
    "retry waits never intercept input needed by /model and other focused selectors",
    commandWait === "waited" && !subscribedToRawInput,
  );
  state.sharedCtx = previousCtx;
}
{
  const previousApi = state.extensionApi;
  const previousCtx = state.sharedCtx;
  const telemetry: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  state.extensionApi = {
    events: {
      emit: (channel: string, payload: unknown) => telemetry.push({ channel, payload: payload as Record<string, unknown> }),
      on: () => () => undefined,
    },
  } as unknown as ExtensionAPI;
  state.sharedCtx = undefined;

  await waitForRateLimit(0);
  const waited = await waitForRateLimit(5);
  state.sharedCtx = {
    ui: { setWorkingMessage: () => undefined },
  } as unknown as ExtensionContext;
  const pendingSkip = waitForRateLimit(1_000);
  for (const skip of [...state.activeWaitSkips]) skip();
  const skipped = await pendingSkip;
  const abortedController = new AbortController();
  abortedController.abort();
  const aborted = await waitForRateLimit(1_000, abortedController.signal);

  const starts = telemetry.filter((event) => event.payload.phase === "start");
  const ends = telemetry.filter((event) => event.payload.phase === "end");
  ok("only positive waits emit matching versioned start/end events", waited === "waited" && starts.length === 3 && ends.length === 3 && telemetry.every((event) => event.channel === LIMITS_WAIT_EVENT_CHANNEL));
  ok("skip and abort telemetry reports actual rather than planned timing", skipped === "skipped" && aborted === "aborted" && ends[1]?.payload.outcome === "skipped" && ends[2]?.payload.outcome === "aborted" && Number(ends[1]?.payload.actualElapsedMs) < Number(ends[1]?.payload.plannedDurationMs) && Number(ends[2]?.payload.actualElapsedMs) < Number(ends[2]?.payload.plannedDurationMs));
  ok("wait event IDs correlate start and end", starts.every((start) => ends.some((end) => end.payload.waitId === start.payload.waitId)));

  state.sharedCtx = undefined;
  state.extensionApi = {
    events: { emit: () => { throw new Error("listener failure"); }, on: () => () => undefined },
  } as unknown as ExtensionAPI;
  ok("wait telemetry failures do not break waits", await waitForRateLimit(1) === "waited");
  state.extensionApi = previousApi;
  state.sharedCtx = previousCtx;
}
{
  const root = mkdtempSync(join(testTmpRoot, "limits-wait-"));
  try {
    const home = join(root, "home");
    const agent = join(root, "agent");
    const project = join(root, "project");
    mkdirSync(join(home, ".config", ".pi"), { recursive: true });
    mkdirSync(agent, { recursive: true });
    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(join(home, ".config", ".pi", "limits-wait.json"), JSON.stringify({ keep: "home" }));
    writeFileSync(join(agent, "limits-wait.json"), JSON.stringify({ keep: "agent" }));
    writeFileSync(join(project, ".limits-wait.json"), JSON.stringify({ keep: "root" }));
    writeFileSync(join(project, ".pi", "limits-wait.json"), JSON.stringify({ keep: "project" }));
    const resolved = __readFallbackSettingsForTests(project, agent, home, true);
    ok("loads settings in documented precedence for trusted projects", resolved.loadedPaths.length === 4 && resolved.config.keep === "project");
    const child = join(project, "child");
    const nested = join(child, "nested");
    mkdirSync(nested, { recursive: true });
    const inherited = __readFallbackSettingsForTests(nested, agent, home, true);
    ok("nested projects inherit the nearest ancestor settings", inherited.config.keep === "project" && inherited.loadedPaths.join() === resolved.loadedPaths.join());

    const childSettings = join(child, ".limits-wait.json");
    writeFileSync(childSettings, JSON.stringify({ keep: "child" }));
    const nearest = __readFallbackSettingsForTests(nested, agent, home, true);
    ok("nearer ancestor root settings beat a farther ancestor Pi file", nearest.config.keep === "child" && nearest.loadedPaths.length === 3 && nearest.loadedPaths.at(-1) === childSettings);

    const localSettings = join(nested, ".limits-wait.json");
    writeFileSync(localSettings, JSON.stringify({ local: true }));
    const local = __readFallbackSettingsForTests(nested, agent, home, true);
    ok("current project settings exclude all ancestor settings but retain global defaults", local.config.local === true && local.config.keep === "agent" && local.loadedPaths.length === 3);
    writeFileSync(localSettings, "{}");
    ok("empty current project settings still stop ancestor lookup", __readFallbackSettingsForTests(nested, agent, home, true).config.keep === "agent");
    writeFileSync(localSettings, "not json");
    const malformed = __readFallbackSettingsForTests(nested, agent, home, true);
    ok("malformed nearest settings warn without selecting a farther ancestor", malformed.warnings.length === 1 && malformed.config.keep === "agent");

    rmSync(localSettings);
    rmSync(childSettings);
    rmSync(join(project, ".limits-wait.json"));
    rmSync(join(project, ".pi", "limits-wait.json"));
    const global = __readFallbackSettingsForTests(nested, agent, home, true);
    ok("missing project and ancestor settings fall back to global settings", global.loadedPaths.length === 2 && global.config.keep === "agent");

    writeFileSync(join(project, ".limits-wait.json"), "not json");
    const untrustedAncestor = __readFallbackSettingsForTests(nested, agent, home, false);
    ok("untrusted projects ignore ancestor settings and warnings", untrustedAncestor.loadedPaths.length === 2 && untrustedAncestor.warnings.length === 0);
    const untrusted = __readFallbackSettingsForTests(project, agent, home, false);
    ok("untrusted projects load only global and agent settings", untrusted.loadedPaths.length === 2 && untrusted.config.keep === "agent" && untrusted.warnings.length === 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
{
  const root = mkdtempSync(join(testTmpRoot, "limits-wait-runtime-trust-"));
  try {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "limits-wait.json"), JSON.stringify({
      "fallback-models": [{ provider: "trust", modelname: "project" }],
    }));
    const projectModel = { provider: "trust", id: "project", api: "openai-completions" } as Model<Api>;
    let trusted = false;
    const ctx = {
      cwd: root,
      isProjectTrusted: () => trusted,
      modelRegistry: {
        find: (provider: string, id: string) => provider === "trust" && id === "project" ? projectModel : undefined,
        hasConfiguredAuth: () => true,
      },
      ui: { notify: () => undefined },
    } as unknown as ExtensionContext;
    loadFallbackSettings(ctx);
    const untrustedCount = state.fallbackModels.length;
    trusted = true;
    loadFallbackSettings(ctx);
    ok("runtime settings honor current project trust", untrustedCount === 0 && state.fallbackModels[0]?.model === projectModel);
  } finally {
    __configureFallbackModelsForTests([]);
    rmSync(root, { recursive: true, force: true });
  }
}
{
  const root = mkdtempSync(join(testTmpRoot, "limits-wait-refresh-"));
  try {
    const settingsDir = join(root, ".pi");
    mkdirSync(settingsDir, { recursive: true });
    const settingsPath = join(settingsDir, "limits-wait.json");
    const primary = { provider: "refresh", id: "primary", api: "openai-completions" } as Model<Api>;
    const first = { provider: "refresh", id: "first", api: "openai-completions" } as Model<Api>;
    const second = { provider: "refresh", id: "second", api: "openai-completions" } as Model<Api>;
    const models = new Map([[first.id, first], [second.id, second]]);
    const ctx = {
      cwd: root,
      modelRegistry: {
        find: (provider: string, id: string) => provider === "refresh" ? models.get(id) : undefined,
        hasConfiguredAuth: () => true,
      },
      ui: { notify: () => undefined },
      isProjectTrusted: () => true,
    } as unknown as ExtensionContext;
    const seen: string[] = [];
    const delegate = ((_model: Model<Api>) => {
      seen.push(state.fallbackModels[0]?.model.id ?? "none");
      return streamFrom([doneEvent(primary)]);
    }) as Parameters<typeof streamWithLimitsRetry>[1];
    const requestContext: Context = { systemPrompt: "", messages: [] };

    state.sharedCtx = ctx;
    state.primaryModel = primary;
    writeFileSync(settingsPath, JSON.stringify({ "fallback-models": [{ provider: "refresh", modelname: "first" }] }));
    await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, primary, requestContext));
    writeFileSync(settingsPath, JSON.stringify({ "fallback-models": [{ provider: "refresh", modelname: "second" }] }));
    await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, primary, requestContext));

    ok("reloads fallback settings before every LLM call", seen.join(",") === "first,second", `seen=${seen.join(",")}`);
  } finally {
    __configureFallbackModelsForTests([]);
    rmSync(root, { recursive: true, force: true });
  }
}

const context: Context = { systemPrompt: "You are pi, a coding agent.\n\nKeep this.", messages: [] };
function mockSelectionModel(id: string): Model<Api> {
  return { provider: "selection", id } as Model<Api>;
}
type ProviderCall = { model: Model<Api>; options?: ModelsSimpleStreamOptions };

async function createRuntime(
  handlers: Record<string, (model: Model<Api>, options?: ModelsSimpleStreamOptions) => ReturnType<typeof streamFrom>>,
  calls: Record<string, ProviderCall[]>,
): Promise<ModelRuntime> {
  // Never load the developer's saved credentials or refresh real OAuth tokens.
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
  for (const [provider, handler] of Object.entries(handlers)) {
    runtime.registerProvider(provider, {
      baseUrl: `https://${provider}.example/v1`,
      apiKey: `${provider}-configured-key`,
      headers: { [`x-${provider}`]: "configured" },
      api: "openai-completions",
      models: [{
        id: `${provider}-model`,
        name: `${provider} model`,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096,
      }],
      streamSimple(model, _requestContext, options) {
        (calls[provider] ??= []).push({ model, options });
        return handler(model, options);
      },
    });
  }
  return runtime;
}

section("disable-all-waiting mode");
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const runtime = await createRuntime({
    anthropic(model) {
      attempts++;
      return streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 60")]);
    },
  }, calls);
  const model = runtime.getModel("anthropic", "anthropic-model")!;

  // Start enabled to prove the disabled extension reload removes an existing
  // process-wide retry handler rather than merely declining to install another.
  const oldRelease = installModelRuntimeInterception();
  const handlers = new Map<string, (event: { payload: unknown }) => unknown>();
  const pi = {
    on: (event: string, handler: (event: { payload: unknown }) => unknown) => {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  const previous = process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING;
  process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING = "true";
  limitsWaitExtension(pi);
  if (previous === undefined) delete process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING;
  else process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING = previous;

  const events = await collect(runtime.streamSimple(model, context));
  ok("disable-all mode surfaces the first provider failure without handling or waiting", attempts === 1 && events.at(-1)?.type === "error");
  ok("disable-all mode registers only prompt sanitisation", handlers.size === 1 && handlers.has("before_provider_request"));
  ok("disable-all mode leaves Pi's cache-warming policy untouched", !handlers.has("cache_warming_decision"));
  ok("disable-all mode preserves normal Anthropic configured headers", calls.anthropic?.[0]?.options?.headers?.["x-anthropic"] === "configured");

  const identity = { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." };
  const payload = { system: [identity, { type: "text", text: "You are pi, a coding agent.\n\nKeep this." }] };
  const sanitised = handlers.get("before_provider_request")?.({ payload }) as typeof payload | undefined;
  ok("disable-all mode keeps Anthropic system-prompt cleaning", sanitised !== payload && sanitised?.system[1]?.text === "Keep this.");
  oldRelease();
}

section("Pi-owned context-overflow handling");
for (const overflowText of [
  "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.",
  "litellm.ContextWindowExceededError: Requested token count exceeds the model's maximum context length of 131072 tokens.",
  "400 Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes",
]) {
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const runtime = await createRuntime({
    overflow(model) {
      attempts++;
      return streamFrom([startEvent(model), errorEvent(model, overflowText)]);
    },
  }, calls);
  const model = runtime.getModel("overflow", "overflow-model")!;
  state.waitingEnabled = true;
  __setNonRetryableTuningForTests(2, 0);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  const terminal = events.at(-1);
  ok(
    "surfaces Pi-recognized provider overflow errors without extension retry",
    attempts === 1 && terminal?.type === "error" && terminal.error.errorMessage === overflowText
      && isContextOverflow(terminal.error, model.contextWindow),
    `attempts=${attempts}, terminal=${terminal?.type}`,
  );
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const overflowText = "request aborted after context_length_exceeded";
  const runtime = await createRuntime({
    abortWordedOverflow(model) {
      attempts++;
      return streamFrom([startEvent(model), errorEvent(model, overflowText)]);
    },
  }, calls);
  const model = runtime.getModel("abortWordedOverflow", "abortWordedOverflow-model")!;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  const terminal = events.at(-1);
  ok(
    "checks Pi overflow patterns before message-based abort heuristics",
    attempts === 1 && terminal?.type === "error" && terminal.reason === "error"
      && isContextOverflow(terminal.error, model.contextWindow),
    `attempts=${attempts}, terminal=${terminal?.type}`,
  );
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const overflowText = "fetch failed Cause: context_length_exceeded: synchronous provider failure";
  const runtime = await createRuntime({
    thrownOverflow() {
      attempts++;
      throw new Error(overflowText);
    },
  }, calls);
  const model = runtime.getModel("thrownOverflow", "thrownOverflow-model")!;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  const terminal = events.at(-1);
  ok(
    "surfaces synchronously thrown Pi-recognized overflow errors without extension retry",
    attempts === 1 && terminal?.type === "error" && terminal.error.errorMessage === overflowText
      && isContextOverflow(terminal.error, model.contextWindow),
    `attempts=${attempts}, terminal=${terminal?.type}`,
  );
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const overflowText = "context_length_exceeded after partial output";
  const runtime = await createRuntime({
    partialThrow(model) {
      return {
        async *[Symbol.asyncIterator]() {
          attempts++;
          yield startEvent(model);
          yield textEvent(model);
          throw new Error(overflowText);
        },
      } as unknown as ReturnType<typeof streamFrom>;
    },
  }, calls);
  const model = runtime.getModel("partialThrow", "partialThrow-model")!;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  const terminal = events.at(-1);
  ok(
    "does not duplicate the stream start when a committed provider throws overflow",
    attempts === 1 && events.filter((event) => event.type === "start").length === 1
      && terminal?.type === "error" && isContextOverflow(terminal.error, model.contextWindow),
    `attempts=${attempts}, starts=${events.filter((event) => event.type === "start").length}`,
  );
  release();
}
for (const mode of ["terminal", "throw"] as const) {
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  let observerCallbacks = 0;
  const provider = `observer${mode}`;
  const overflowText = `context_length_exceeded from ${mode}`;
  const runtime = await createRuntime({
    [provider](model, options) {
      return {
        async *[Symbol.asyncIterator]() {
          attempts++;
          await options?.onPayload?.({}, model);
          await fetch(`data:text/plain,${mode}`);
          if (mode === "throw") throw new Error(overflowText);
          yield startEvent(model);
          yield errorEvent(model, overflowText);
        },
      } as unknown as ReturnType<typeof streamFrom>;
    },
  }, calls);
  const model = runtime.getModel(provider, `${provider}-model`)!;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context, {
    onResponse: () => {
      observerCallbacks++;
      throw new Error("observer callback failed");
    },
  }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const terminal = events.at(-1);
  ok(
    mode === "throw"
      ? "preserves a thrown provider overflow over observer callback failures"
      : "does not retry behind a surfaced overflow when an observer callback fails",
    attempts === 1 && observerCallbacks === 1 && terminal?.type === "error"
      && terminal.error.errorMessage === overflowText
      && isContextOverflow(terminal.error, model.contextWindow),
    `attempts=${attempts}, callbacks=${observerCallbacks}, error=${terminal?.type === "error" ? terminal.error.errorMessage : terminal?.type}`,
  );
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const overflowText = "context_length_exceeded before hanging observer callback";
  const runtime = await createRuntime({
    hangingObserver(model, options) {
      return {
        async *[Symbol.asyncIterator]() {
          attempts++;
          await options?.onPayload?.({}, model);
          await fetch("data:text/plain,hanging-observer");
          throw new Error(overflowText);
        },
      } as unknown as ReturnType<typeof streamFrom>;
    },
  }, calls);
  const model = runtime.getModel("hangingObserver", "hangingObserver-model")!;
  const release = installModelRuntimeInterception();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    collect(runtime.streamSimple(model, context, {
      onResponse: () => new Promise<void>(() => undefined),
    })),
    new Promise<undefined>((resolve) => { timeout = setTimeout(() => resolve(undefined), 100); }),
  ]);
  if (timeout) clearTimeout(timeout);
  const terminal = result?.at(-1);
  ok(
    "does not let a hanging observer callback delay Pi-owned overflow",
    attempts === 1 && terminal?.type === "error"
      && terminal.error.errorMessage === overflowText
      && isContextOverflow(terminal.error, model.contextWindow),
    `attempts=${attempts}, terminal=${terminal?.type ?? "timeout"}`,
  );
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let selectedModel: Model<Api> | undefined;
  const runtime = await createRuntime({
    overflowPrimary(model) {
      return streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 60")]);
    },
    overflowFallback(model) {
      return streamFrom([startEvent(model), errorEvent(model, "context_length_exceeded on fallback")]);
    },
  }, calls);
  const primary = runtime.getModel("overflowPrimary", "overflowPrimary-model")!;
  const fallback = runtime.getModel("overflowFallback", "overflowFallback-model")!;
  const fallbackCtx = {
    model: primary,
    ui: { notify: () => undefined },
  } as unknown as ExtensionContext;
  __configureFallbackModelsForTests([{ model: fallback }], fallbackCtx);
  state.extensionApi = {
    setModel: async (next: Model<Api>) => {
      selectedModel = next;
      (fallbackCtx as unknown as { model: Model<Api> }).model = next;
      return true;
    },
    setThinkingLevel: () => undefined,
  } as unknown as typeof state.extensionApi;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context));
  const terminal = events.at(-1);
  ok(
    "commits an already-attempted fallback before Pi receives its overflow",
    calls.overflowPrimary?.length === 1 && calls.overflowFallback?.length === 1
      && selectedModel === fallback && terminal?.type === "error"
      && terminal.error.model === fallback.id
      && isContextOverflow(terminal.error, fallback.contextWindow),
    `primary=${calls.overflowPrimary?.length}, fallback=${calls.overflowFallback?.length}, selected=${selectedModel?.id}`,
  );
  release();
  state.extensionApi = undefined;
  __configureFallbackModelsForTests([]);
}
for (const mode of ["newer-selection", "switch-rejected"] as const) {
  const calls: Record<string, ProviderCall[]> = {};
  let setModelCalls = 0;
  let mutableCtx: { model: Model<Api>; ui: { notify: () => void } };
  const runtime = await createRuntime({
    guardedPrimary(model) {
      if (mode === "newer-selection") mutableCtx.model = unrelated;
      return streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 60")]);
    },
    guardedFallback(model) {
      return streamFrom([startEvent(model), errorEvent(model, "context_length_exceeded on guarded fallback")]);
    },
    unrelated(model) {
      return streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const primary = runtime.getModel("guardedPrimary", "guardedPrimary-model")!;
  const fallback = runtime.getModel("guardedFallback", "guardedFallback-model")!;
  const unrelated = runtime.getModel("unrelated", "unrelated-model")!;
  mutableCtx = { model: primary, ui: { notify: () => undefined } };
  __configureFallbackModelsForTests([{ model: fallback }], mutableCtx as unknown as ExtensionContext);
  state.extensionApi = {
    setModel: async () => {
      setModelCalls++;
      return false;
    },
    setThinkingLevel: () => undefined,
  } as unknown as typeof state.extensionApi;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context));
  const terminal = events.at(-1);
  ok(
    mode === "newer-selection"
      ? "never overrides a newer user model selection while surfacing fallback overflow"
      : "surfaces fallback overflow without retry when Pi rejects model commitment",
    calls.guardedPrimary?.length === 1 && calls.guardedFallback?.length === 1
      && terminal?.type === "error" && isContextOverflow(terminal.error, fallback.contextWindow)
      && (mode === "newer-selection"
        ? setModelCalls === 0 && mutableCtx.model === unrelated
        : setModelCalls === 1 && mutableCtx.model === primary),
    `setModelCalls=${setModelCalls}, current=${mutableCtx.model.id}`,
  );
  release();
  state.extensionApi = undefined;
  __configureFallbackModelsForTests([]);
}
for (const mode of ["silent", "length"] as const) {
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const provider = `${mode}Overflow`;
  const runtime = await createRuntime({
    [provider](model) {
      attempts++;
      const result = message(model);
      if (mode === "silent") {
        result.usage.input = model.contextWindow + 1;
        result.usage.totalTokens = result.usage.input;
      } else {
        result.stopReason = "length";
        result.usage.input = Math.ceil(model.contextWindow * 0.99);
        result.usage.output = 0;
        result.usage.totalTokens = result.usage.input;
      }
      return streamFrom([
        startEvent(model),
        { type: "done", reason: mode === "silent" ? "stop" : "length", message: result },
      ]);
    },
  }, calls);
  const model = runtime.getModel(provider, `${provider}-model`)!;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  const terminal = events.at(-1);
  ok(
    mode === "silent"
      ? "passes through successful over-window usage for Pi to compact"
      : "passes through zero-output length stops that fill Pi's context window",
    attempts === 1 && terminal?.type === "done"
      && isContextOverflow(terminal.message, model.contextWindow),
    `attempts=${attempts}, terminal=${terminal?.type}`,
  );
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const throttledText = "rate limit: too many tokens; retry in 0.001s";
  const runtime = await createRuntime({
    throttled(model) {
      attempts++;
      return attempts === 1
        ? streamFrom([startEvent(model), errorEvent(model, throttledText)])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const model = runtime.getModel("throttled", "throttled-model")!;
  const sample = errorEvent(model, throttledText);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  ok(
    "retains Pi's non-overflow exclusion for throttling messages",
    sample.type === "error" && !isContextOverflow(sample.error, model.contextWindow)
      && attempts === 2 && events.at(-1)?.type === "done",
    `attempts=${attempts}`,
  );
  release();
}
__setNonRetryableTuningForTests(1_000_000, 5_000);

section("unknown-error retry integration");
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const runtime = await createRuntime({
    unknown(model) {
      attempts++;
      return attempts === 1
        ? streamFrom([startEvent(model), errorEvent(model, "Internal server error")])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const model = runtime.getModel("unknown", "unknown-model")!;
  state.waitingEnabled = true;
  __setNonRetryableTuningForTests(2, 0);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  ok("unknown errors wait and retry by default", attempts === 2 && events.at(-1)?.type === "done");
  release();
  __setNonRetryableTuningForTests(1_000_000, 5_000);
}
{
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({
    unknown(model) { return streamFrom([startEvent(model), errorEvent(model, "Internal server error")]); },
  }, calls);
  const model = runtime.getModel("unknown", "unknown-model")!;
  state.waitingEnabled = false;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  ok("disabled unknown-error waiting surfaces the first failure", calls.unknown?.length === 1 && events.at(-1)?.type === "error");
  release();
  state.waitingEnabled = true;
}

for (const status of [400, 403] as const) {
  const calls: Record<string, ProviderCall[]> = {};
  const provider = `http${status}`;
  let attempts = 0;
  const runtime = await createRuntime({
    [provider](model, options) {
      attempts++;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          await options?.onResponse?.({ status: attempts === 1 ? status : 200, headers: {} }, model);
          stream.push(startEvent(model));
          stream.push(attempts === 1 ? errorEvent(model, `HTTP ${status} persistent`) : doneEvent(model));
        } catch (error) {
          stream.push(startEvent(model));
          stream.push(errorEvent(model, error instanceof Error ? error.message : String(error)));
        }
        stream.end();
      });
      return stream;
    },
  }, calls);
  const model = runtime.getModel(provider, `${provider}-model`)!;
  state.waitingEnabled = true;
  __setNonRetryableTuningForTests(2, 0);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  ok(`HTTP ${status} remains retry-all eligible`, attempts === 2 && events.at(-1)?.type === "done", `attempts=${attempts}`);
  release();
}
__setNonRetryableTuningForTests(1_000_000, 5_000);

section("Non-transient provider usage limits");
for (const waiting of [false, true]) {
  for (const thrown of [false, true]) {
    for (const detail of [
      "subscription_sharing_workplace_individual_usage_limit_exceeded",
      "You've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it at admin.openai.com → Workspace → Usage limits.",
      '{"error":{"code":"1308","message":"Usage limit reached"}}',
      '{"error":{"code":1308,"message":"Usage limit reached"}}',
    ]) {
      let attempts = 0;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 500);
      const failure = `HTTP 429 retry-after-ms 60000; ${detail}`;
      state.waitingEnabled = waiting;
      __setNonRetryableTuningForTests(2, 0);
      try {
        const events = await collect(streamWithLimitsRetry({} as ModelRuntime, ((requested: Model<Api>) => {
          attempts++;
          if (thrown) throw new Error(failure);
          return streamFrom([startEvent(requested), errorEvent(requested, failure)]);
        }) as RuntimeStreamSimpleFn, { provider: "openai", id: "workspace", api: "openai-responses" } as Model<Api>, context, { signal: controller.signal }));
        const terminal = events.at(-1);
        ok(`usage limit uses bounded retry-all policy (waiting=${waiting}, thrown=${thrown}, detail=${detail})`,
          attempts === (waiting ? 2 : 1) && terminal?.type === "error"
            && terminal.reason === "error" && terminal.error.errorMessage?.includes(detail) === true);
      } finally { clearTimeout(timeout); controller.abort(); }
    }
  }
}
state.waitingEnabled = true;
__setNonRetryableTuningForTests(1_000_000, 5_000);

section("RPC-mode liveliness and terminal errors");
{
  type Notification = { message: string; type?: string };
  const rpcModel = { provider: "rpc", id: "rpc-model", api: "openai-completions" } as Model<Api>;
  const makeCtx = (notifications: Notification[], statuses: Array<string | undefined>) => ({
    cwd: process.cwd(),
    mode: "rpc",
    hasUI: true,
    isProjectTrusted: () => true,
    ui: {
      notify: (message: string, type?: string) => { notifications.push({ message, type }); },
      setStatus: (_key: string, text: string | undefined) => { statuses.push(text); },
      setWorkingMessage: () => undefined,
      onTerminalInput: () => () => undefined,
    },
  } as unknown as ExtensionContext);
  const previousCtx = state.sharedCtx;
  const previousPrimary = state.primaryModel;

  {
    const notifications: Notification[] = [];
    const statuses: Array<string | undefined> = [];
    state.sharedCtx = makeCtx(notifications, statuses);
    state.primaryModel = rpcModel;
    state.waitingEnabled = true;
    __setNonRetryableTuningForTests(2, 50);
    let attempts = 0;
    const delegate = ((model: Model<Api>) => {
      attempts++;
      return attempts === 1
        ? streamFrom([startEvent(model), errorEvent(model, "Internal server error")])
        : streamFrom([startEvent(model), doneEvent(model)]);
    }) as Parameters<typeof streamWithLimitsRetry>[1];
    const events = await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, rpcModel, context));
    ok(
      "planned retries never notify at error level in RPC mode",
      attempts === 2 && events.at(-1)?.type === "done"
        && notifications.length > 0 && notifications.every((entry) => entry.type === "info"),
      JSON.stringify(notifications),
    );
    ok(
      "retry liveliness describes what it does and why",
      notifications.some((entry) => /retrying after error/i.test(entry.message) && entry.message.includes("Internal server error"))
        && notifications.some((entry) => /still alive, waiting/i.test(entry.message)),
      JSON.stringify(notifications),
    );
    ok(
      "liveliness status is published and cleared",
      statuses.some((text) => typeof text === "string") && statuses.at(-1) === undefined,
      JSON.stringify(statuses),
    );
  }

  {
    const notifications: Notification[] = [];
    const statuses: Array<string | undefined> = [];
    state.sharedCtx = makeCtx(notifications, statuses);
    state.primaryModel = rpcModel;
    state.waitingEnabled = false;
    const delegate = ((model: Model<Api>) =>
      streamFrom([startEvent(model), errorEvent(model, "Internal server error")])
    ) as Parameters<typeof streamWithLimitsRetry>[1];
    const events = await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, rpcModel, context));
    const errors = notifications.filter((entry) => entry.type === "error");
    ok(
      "giving up notifies exactly one error in RPC mode",
      events.at(-1)?.type === "error" && errors.length === 1
        && errors[0]!.message.includes("not retrying") && errors[0]!.message.includes("Internal server error"),
      JSON.stringify(notifications),
    );
  }

  state.waitingEnabled = true;
  __setNonRetryableTuningForTests(1_000_000, 5_000);
  state.sharedCtx = previousCtx;
  state.primaryModel = previousPrimary;
}

section("retry-period session summary lifecycle");
{
  type LifecycleHandler = (event: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, LifecycleHandler[]>();
  const entries: Array<{ customType: string; data: unknown }> = [];
  const telemetry: unknown[] = [];
  const pi = {
    on: (event: string, handler: LifecycleHandler) => {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
    getThinkingLevel: () => "off",
    appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
    events: {
      emit: (_channel: string, payload: unknown) => telemetry.push(payload),
      on: () => () => undefined,
    },
  } as unknown as ExtensionAPI;
  const fire = async (event: string) => {
    for (const handler of handlers.get(event) ?? []) await handler({}, {});
  };

  __configureFallbackModelsForTests([]);
  limitsWaitExtension(pi);
  const warmingHandlers = handlers.get("cache_warming_decision") ?? [];
  for (const action of ["warm", "stop"] as const) {
    const result = await warmingHandlers[0]?.({
      type: "cache_warming_decision",
      warmCost: 0.01,
      missCost: 1,
      continuationProbability: 1,
      action,
    }, {}) as { action?: string } | undefined;
    ok(`enabled retry interception vetoes cache warming when Pi proposes ${action}`, warmingHandlers.length === 1 && result?.action === "stop");
  }
  ok("cache-warming veto creates no retry summaries or wait telemetry", entries.length === 0 && telemetry.length === 0);
  state.waitingEnabled = true;
  __setNonRetryableTuningForTests(3, 10);
  let attempts = 0;
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({
    summary(model) {
      attempts++;
      if (attempts === 1) return streamFrom([startEvent(model), errorEvent(model, "HTTP 400   repeated\nreason")]);
      if (attempts === 2) return streamFrom([startEvent(model), errorEvent(model, " HTTP 400 repeated reason ")]);
      return streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const model = runtime.getModel("summary", "summary-model")!;
  const events = await collect(runtime.streamSimple(model, context));
  ok("finalized retry summary waits for turn_end", events.at(-1)?.type === "done" && entries.length === 0);
  await fire("turn_end");
  const summary = entries[0]?.data as { totalWaitingTime?: number; reasons?: string[]; retries_total?: number } | undefined;
  ok("persists one deduped retry summary with actual wait and retry count", entries.length === 1 && entries[0]?.customType === LIMITS_WAIT_ENTRY_TYPE && summary?.retries_total === 2 && summary.reasons?.join("|") === "HTTP 400 repeated reason" && Number(summary.totalWaitingTime) > 0, JSON.stringify(entries));
  ok("session summary uses only the standard data fields", summary !== undefined && Object.keys(summary).sort().join(",") === "reasons,retries_total,totalWaitingTime");
  const waitStart = telemetry.find((payload) => (payload as { phase?: string }).phase === "start") as Record<string, unknown> | undefined;
  const waitEnd = telemetry.find((payload) => (payload as { phase?: string }).phase === "end") as Record<string, unknown> | undefined;
  ok("managed wait telemetry includes period, model, error, plan, elapsed, and outcome", typeof waitStart?.periodId === "string" && (waitStart.model as { id?: string } | undefined)?.id === "summary-model" && waitStart.error === "HTTP 400 repeated reason" && Number(waitStart.plannedDeadline) >= Number(waitStart.startedAt) && waitEnd?.outcome === "waited" && Number(waitEnd.actualElapsedMs) > 0);

  const abortController = new AbortController();
  const abortCalls: Record<string, ProviderCall[]> = {};
  const abortRuntime = await createRuntime({
    summaryAbort(model) {
      setTimeout(() => abortController.abort(), 5);
      return streamFrom([startEvent(model), errorEvent(model, "fetch failed retry-after 60")]);
    },
  }, abortCalls);
  const abortModel = abortRuntime.getModel("summaryAbort", "summaryAbort-model")!;
  const abortedEvents = await collect(abortRuntime.streamSimple(abortModel, context, { signal: abortController.signal }));
  await fire("turn_end");
  const abortedSummary = entries[1]?.data as { totalWaitingTime?: number; reasons?: string[]; retries_total?: number } | undefined;
  ok("an aborted managed wait still persists elapsed time and reason without claiming a completed retry", endsAborted(abortedEvents) && abortedSummary?.retries_total === 0 && Number(abortedSummary.totalWaitingTime) > 0 && abortedSummary.reasons?.[0] === "fetch failed retry-after 60", JSON.stringify(entries));

  await fire("agent_end");
  await fire("session_shutdown");
  ok("agent/shutdown finalization cannot duplicate flushed summaries", entries.length === 2);
  __setNonRetryableTuningForTests(1_000_000, 5_000);
}

section("real ModelRuntime retry integration");
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  let formalResponses = 0;
  const runtime = await createRuntime({
    primary(model, options) {
      attempts++;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          await options?.onResponse?.({ status: attempts === 1 ? 429 : 200, headers: attempts === 1 ? { "retry-after": "0.001" } : {} }, model);
          stream.push(startEvent(model));
          stream.push(attempts === 1 ? errorEvent(model, "limited") : doneEvent(model));
        } catch (error) {
          stream.push(startEvent(model));
          stream.push(errorEvent(model, error instanceof Error ? error.message : String(error)));
        }
        stream.end();
      });
      return stream;
    },
  }, calls);
  const model = runtime.getModel("primary", "primary-model")!;
  const getAuth = runtime.getAuth.bind(runtime);
  let authResolutions = 0;
  runtime.getAuth = ((...args: Parameters<ModelRuntime["getAuth"]>) => {
    authResolutions++;
    return getAuth(...args as [Model<Api>, object]);
  }) as ModelRuntime["getAuth"];
  const release = installModelRuntimeInterception();
  const returned = runtime.streamSimple(model, context, { onResponse: () => { formalResponses++; } });
  ok("streamSimple remains synchronous", typeof (returned as { then?: unknown }).then !== "function");
  const events = await collect(returned);
  ok("429 response retries through current ModelRuntime", attempts === 2 && events.at(-1)?.type === "done", `attempts=${attempts}`);
  ok("auth is resolved afresh on every attempt", authResolutions === 2, `authResolutions=${authResolutions}`);
  ok("composes the existing onResponse callback before retry", formalResponses === 2, `responses=${formalResponses}`);
  release();
}

section("exact-model configured reasoning");
for (const configured of ["off", "high"] as const) {
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const runtime = await createRuntime({
    reasoning(model) {
      attempts++;
      return attempts === 1
        ? streamFrom([startEvent(model), errorEvent(model, "fetch failed retry-after 0.001")])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const model = runtime.getModel("reasoning", "reasoning-model")!;
  __configureFallbackModelsForTests([{ model, reasoningEffort: configured }]);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context, { reasoning: configured === "off" ? "high" : "low" }));
  const levels = calls.reasoning?.map((call) => call.options?.reasoning);
  ok(
    configured === "off" ? "configured reasoning off removes incoming reasoning on primary and retry" : "configured reasoning overrides incoming reasoning on primary and retry",
    attempts === 2 && levels?.every((level) => level === (configured === "off" ? undefined : configured)) === true && events.at(-1)?.type === "done",
    `levels=${levels?.join(",")}`,
  );
  release();
  __configureFallbackModelsForTests([]);
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let primaryCalls = 0;
  const runtime = await createRuntime({
    cyclePrimary(model) {
      primaryCalls++;
      return primaryCalls === 1
        ? streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 0.01")])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
    cycleFallback(model) {
      return streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 0.01")]);
    },
  }, calls);
  const primary = runtime.getModel("cyclePrimary", "cyclePrimary-model")!;
  const fallback = runtime.getModel("cycleFallback", "cycleFallback-model")!;
  __configureFallbackModelsForTests([{ model: primary, reasoningEffort: "off" }, { model: fallback }]);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context, { reasoning: "high", signal: AbortSignal.timeout(2_000) }));
  const primaryLevels = calls.cyclePrimary?.map((call) => call.options?.reasoning);
  ok("configured exact-model reasoning survives rate-limit fallback cycling", primaryCalls === 2 && primaryLevels?.every((level) => level === undefined) === true && events.at(-1)?.type === "done", `levels=${primaryLevels?.join(",")}`);
  release();
  __configureFallbackModelsForTests([]);
}

section("authentication and network retry semantics");
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const runtime = await createRuntime({
    auth(model) {
      attempts++;
      return attempts === 1
        ? streamFrom([startEvent(model), errorEvent(model, '401 {"type":"authentication_error","message":"Invalid authentication credentials"} retry-after 0.001')])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const model = runtime.getModel("auth", "auth-model")!;
  const getAuth = runtime.getAuth.bind(runtime);
  let authResolutions = 0;
  runtime.getAuth = ((...args: Parameters<ModelRuntime["getAuth"]>) => {
    authResolutions++;
    return getAuth(...args as [Model<Api>, object]);
  }) as ModelRuntime["getAuth"];
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context));
  ok("authentication refresh errors re-enter runtime auth", attempts === 2 && authResolutions === 2 && events.at(-1)?.type === "done");
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const runtime = await createRuntime({
    network(model) {
      attempts++;
      return attempts === 1
        ? streamFrom([startEvent(model), errorEvent(model, "fetch failed retry-after 0.001")])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
    fallback(model) { return streamFrom([startEvent(model), doneEvent(model)]); },
  }, calls);
  const primary = runtime.getModel("network", "network-model")!;
  const fallback = runtime.getModel("fallback", "fallback-model")!;
  __configureFallbackModelsForTests([{ model: fallback }]);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context));
  ok("network errors retry the same runtime model", calls.network?.length === 2 && !calls.fallback && events.at(-1)?.type === "done");
  release();
  __configureFallbackModelsForTests([]);
}

section("waiting disabled: fall back without waiting");
for (const [label, failure] of [
  ["a rate limit", "HTTP 429 rate_limit_error retry-after 600"],
  ["an overload", "server_is_overloaded"],
  ["a network error", "fetch failed"],
  ["an unknown error", "Internal server error"],
] as const) {
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({
    noWaitPrimary(model) { return streamFrom([startEvent(model), errorEvent(model, failure)]); },
    noWaitSecond(model) { return streamFrom([startEvent(model), errorEvent(model, failure)]); },
    noWaitThird(model) { return streamFrom([startEvent(model), doneEvent(model)]); },
  }, calls);
  const primary = runtime.getModel("noWaitPrimary", "noWaitPrimary-model")!;
  const second = runtime.getModel("noWaitSecond", "noWaitSecond-model")!;
  const third = runtime.getModel("noWaitThird", "noWaitThird-model")!;
  const ctx = { model: primary, ui: { notify: () => undefined } } as unknown as ExtensionContext;
  const setModel = async (next: Model<Api>) => {
    (ctx as unknown as { model: Model<Api> }).model = next;
    return true;
  };
  const telemetry: unknown[] = [];
  const run = async (models: Model<Api>[]) => {
    __configureFallbackModelsForTests(models.map((model) => ({ model })), ctx);
    (ctx as unknown as { model: Model<Api> }).model = primary;
    state.extensionApi = {
      setModel,
      setThinkingLevel: () => undefined,
      events: { emit: (_channel: string, payload: unknown) => telemetry.push(payload) },
    } as unknown as typeof state.extensionApi;
    for (const key of Object.keys(calls)) delete calls[key];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    const release = installModelRuntimeInterception();
    try {
      return await collect(runtime.streamSimple(primary, context, { signal: controller.signal }));
    } finally {
      clearTimeout(timeout);
      release();
    }
  };
  state.waitingEnabled = false;
  try {
    const recovered = await run([primary, second, third]);
    ok(`waiting disabled: ${label} moves down the fallback list at once`,
      calls.noWaitPrimary?.length === 1 && calls.noWaitSecond?.length === 1 && calls.noWaitThird?.length === 1
        && recovered.at(-1)?.type === "done" && telemetry.length === 0,
      `calls=${JSON.stringify(Object.fromEntries(Object.entries(calls).map(([k, v]) => [k, v.length])))}`);
    const exhausted = await run([primary, second]);
    const terminal = exhausted.at(-1);
    ok(`waiting disabled: ${label} on every fallback surfaces the last error without waiting`,
      calls.noWaitPrimary?.length === 1 && calls.noWaitSecond?.length === 1
        && terminal?.type === "error" && terminal.reason === "error"
        && terminal.error.errorMessage?.includes(failure) === true && telemetry.length === 0,
      `terminal=${terminal?.type === "error" ? terminal.error.errorMessage : terminal?.type}`);
    const alone = await run([]);
    ok(`waiting disabled: ${label} without fallbacks surfaces immediately`,
      calls.noWaitPrimary?.length === 1 && alone.at(-1)?.type === "error" && telemetry.length === 0);
  } finally {
    state.waitingEnabled = true;
    state.extensionApi = undefined;
    __configureFallbackModelsForTests([]);
  }
}

section("synthetic runtime calls stay outside fallback routing");
{
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({
    "pi-sentinel": (model) => streamFrom([doneEvent(model)]),
    ordinary: (model) => streamFrom([doneEvent(model)]),
    fallback: (model) => streamFrom([doneEvent(model)]),
  }, calls);
  const fallback = runtime.getModel("fallback", "fallback-model")!;
  const syntheticProvider = runtime.getModel("pi-sentinel", "pi-sentinel-model")!;
  const ordinary = runtime.getModel("ordinary", "ordinary-model")!;
  const syntheticId = { ...ordinary, id: "synthetic-sentinel" };
  __configureFallbackModelsForTests([{ model: fallback }]);
  const release = installModelRuntimeInterception();
  try {
    const providerEvents = await collect(runtime.streamSimple(syntheticProvider, context));
    // The ordinary provider implementation accepts the dispatched model; only
    // its ID changes, matching Pi's internal synthetic-model naming convention.
    const idEvents = await collect(runtime.streamSimple(syntheticId, context));
    ok("synthetic provider and model prefixes bypass configured fallback dispatch",
      providerEvents.at(-1)?.type === "done" && idEvents.at(-1)?.type === "done"
      && calls["pi-sentinel"]?.length === 1 && calls.ordinary?.length === 1 && !calls.fallback);
  } finally {
    release();
    __configureFallbackModelsForTests([]);
  }
}

section("installed OpenAI provider HTTP integration");
{
  let requests = 0;
  let providerStatuses = [429, 500, 200];
  const server = createServer((request, response) => {
    if (request.url === "/unrelated") {
      response.writeHead(503, { "content-type": "text/plain", "retry-after": "120" });
      response.end("unrelated extension fetch");
      return;
    }
    requests++;
    const status = providerStatuses[requests - 1] ?? 200;
    if (status >= 400) {
      response.writeHead(status, { "content-type": "application/json", "retry-after": "0.001" });
      response.end(JSON.stringify({ error: { message: status === 400 ? "context_length_exceeded" : status === 429 ? "limited" : "overloaded", type: status === 429 ? "rate_limit_error" : "server_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      `data: ${JSON.stringify({ id: "response", object: "chat.completion.chunk", created: 1, model: "http-model", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}`,
      `data: ${JSON.stringify({ id: "response", object: "chat.completion.chunk", created: 1, model: "http-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
      "",
    ].join("\n\n"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
    runtime.registerProvider("http-openai", {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: "local-test-key",
      api: "openai-completions",
      models: [{
        id: "http-model", name: "HTTP model", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
      }],
    });
    const model = runtime.getModel("http-openai", "http-model")!;
    const release = installModelRuntimeInterception();
    const started = Date.now();
    const formalResponses: number[] = [];
    let payloadCalls = 0;
    // Cold SDK imports and HTTP retries need room on busy Evergreen workers,
    // but must still finish before the unrelated fetch's 120-second delay.
    const coldProviderBudgetMs = 60_000;
    const events = await collect(runtime.streamSimple(model, { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] }, {
      maxRetries: 2,
      signal: AbortSignal.timeout(coldProviderBudgetMs),
      onPayload: async () => {
        payloadCalls++;
        // This failed nested fetch shares the attempt's async chain but is not
        // a provider URL and must not overwrite provider response metadata.
        await fetch(`http://127.0.0.1:${address.port}/unrelated`);
        return undefined;
      },
      onResponse: (response) => { formalResponses.push(response.status); },
    }));
    ok("real installed provider preserves Retry-After from SDK-hidden failures", requests === 3 && events.at(-1)?.type === "done" && Date.now() - started < coldProviderBudgetMs, `requests=${requests}, elapsed=${Date.now() - started}, terminal=${JSON.stringify(events.at(-1))}`);
    ok("observer delivers mixed failed and successful formal responses exactly once", formalResponses.join(",") === "429,500,200", `responses=${formalResponses.join(",")}`);
    ok("HTTP response observation preserves native retries within one provider invocation", payloadCalls === 1, `payloadCalls=${payloadCalls}`);

    requests = 0;
    providerStatuses = [429, 429, 200];
    const repeatedResponses: number[] = [];
    const repeatedEvents = await collect(runtime.streamSimple(model, { messages: [{ role: "user", content: "hello again", timestamp: Date.now() }] }, {
      maxRetries: 2,
      signal: AbortSignal.timeout(30_000),
      onResponse: (response) => { repeatedResponses.push(response.status); },
    }));
    ok("observer preserves repeated hidden statuses without deduplicating distinct responses", repeatedEvents.at(-1)?.type === "done" && repeatedResponses.join(",") === "429,429,200", `responses=${repeatedResponses.join(",")}`);

    requests = 0;
    providerStatuses = [400];
    const overflowResponses: number[] = [];
    const overflowEvents = await collect(runtime.streamSimple(model, context, {
      maxRetries: 0,
      signal: AbortSignal.timeout(5_000),
      onResponse: (response) => { overflowResponses.push(response.status); },
    }));
    const overflowTerminal = overflowEvents.at(-1);
    ok("HTTP error bodies retain Pi-owned overflow recovery without retrying",
      requests === 1 && overflowResponses.join(",") === "400"
      && overflowTerminal?.type === "error" && Boolean(overflowTerminal.error.errorMessage?.includes("context_length_exceeded")),
      `requests=${requests}, terminal=${JSON.stringify(overflowTerminal)}`);

    requests = 0;
    providerStatuses = [429, 200];
    const overrideRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
    overrideRuntime.registerProvider("runtime-override", {
      baseUrl: "https://pre-prepare.invalid/v1",
      apiKey: "override-key",
      api: "openai-completions",
      models: [{
        id: "override-model", name: "Override model", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
      }],
    });
    const overrideModel = overrideRuntime.getModel("runtime-override", "override-model")!;
    const originalGetAuth = overrideRuntime.getAuth.bind(overrideRuntime);
    overrideRuntime.getAuth = (async (...args: Parameters<ModelRuntime["getAuth"]>) => {
      const resolution = await originalGetAuth(...args as [Model<Api>, object]);
      return resolution ? {
        ...resolution,
        auth: { ...resolution.auth, baseUrl: `http://127.0.0.1:${address.port}/v1` },
      } : resolution;
    }) as ModelRuntime["getAuth"];
    const overrideResponses: number[] = [];
    const overrideEvents = await collect(overrideRuntime.streamSimple(overrideModel, { messages: [{ role: "user", content: "override", timestamp: Date.now() }] }, {
      maxRetries: 1,
      signal: AbortSignal.timeout(30_000),
      onResponse: (response) => { overrideResponses.push(response.status); },
    }));
    ok("observer follows the runtime/credential-overridden effective endpoint", overrideModel.baseUrl.includes("pre-prepare.invalid") && requests === 2 && overrideEvents.at(-1)?.type === "done" && overrideResponses.join(",") === "429,200", `requests=${requests}, responses=${overrideResponses.join(",")}`);
    release();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
{
  const installed = globalThis.fetch;
  const laterOwner = (async (...args: Parameters<typeof fetch>) => installed(...args)) as typeof fetch;
  globalThis.fetch = laterOwner;
  const result = await withAttemptResponseObserver(() => undefined, async () => "pass-through");
  ok("observer does not stack over or overwrite a later fetch owner", result === "pass-through" && globalThis.fetch === laterOwner);
  globalThis.fetch = installed;
}

section("real ModelRuntime fallback and option isolation");
{
  const calls: Record<string, ProviderCall[]> = {};
  const payloadModels: string[] = [];
  const runtime = await createRuntime({
    primary(model, options) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        try {
          await options?.onResponse?.({ status: 429, headers: { "retry-after": "60" } }, model);
          stream.push(errorEvent(model, "limited"));
        } catch (error) {
          stream.push(errorEvent(model, error instanceof Error ? error.message : String(error)));
        }
        stream.end();
      });
      return stream;
    },
    fallback(model, options) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        await options?.onPayload?.({ model: model.id }, model);
        await options?.onResponse?.({ status: 200, headers: {} }, model);
        stream.push(startEvent(model));
        stream.push(doneEvent(model));
        stream.end();
      });
      return stream;
    },
  }, calls);
  const primary = runtime.getModel("primary", "primary-model")!;
  const fallback = runtime.getModel("fallback", "fallback-model")!;
  __configureFallbackModelsForTests([{ model: fallback }]);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context, {
    apiKey: "primary-explicit-secret",
    headers: { authorization: "Bearer primary-secret", "x-primary-only": "yes" },
    env: { PRIMARY_SECRET: "yes" },
    transformHeaders: (headers) => ({ ...headers, "x-transformed-primary": "yes" }),
    onPayload: (_payload, currentModel) => { payloadModels.push(currentModel.provider); },
  }));
  const fallbackOptions = calls.fallback?.[0]?.options;
  ok("fallback delegates through the target provider runtime", calls.primary?.length === 1 && calls.fallback?.length === 1 && events.at(-1)?.type === "done", `primary=${calls.primary?.length}, fallback=${calls.fallback?.length}, last=${events.at(-1)?.type}`);
  ok("target runtime composes fallback auth and configured headers", fallbackOptions?.apiKey === "fallback-configured-key" && fallbackOptions.headers?.["x-fallback"] === "configured");
  ok("does not leak primary auth/header/env transforms across providers", !fallbackOptions?.headers?.authorization && !("PRIMARY_SECRET" in (fallbackOptions?.env ?? {})) && !("x-primary-only" in (fallbackOptions?.headers ?? {})) && !("x-transformed-primary" in (fallbackOptions?.headers ?? {})));
  ok("preserves formal onPayload flow for fallback", payloadModels.join(",") === "fallback", `payloadModels=${payloadModels}`);
  release();
  __configureFallbackModelsForTests([]);
}
{
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({
    same(model) {
      return model.id === "same-model"
        ? streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 60")])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const primary = runtime.getModel("same", "same-model")!;
  const fallback = { ...primary, id: "same-fallback", name: "same fallback" };
  __configureFallbackModelsForTests([{ model: fallback, reasoningEffort: "off" }]);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context, {
    reasoning: "high",
    apiKey: "same-source-secret",
    headers: { authorization: "Bearer same-source", "x-source-only": "yes" },
    env: { SAME_SOURCE_SECRET: "yes" },
    transformHeaders: (headers) => ({ ...headers, "x-source-transform": "yes" }),
    sourceProviderOption: "must-not-leak",
  } as ModelsSimpleStreamOptions));
  const fallbackOptions = calls.same?.[1]?.options as (ModelsSimpleStreamOptions & { sourceProviderOption?: string }) | undefined;
  ok("same-provider fallback honours explicit reasoning off", fallbackOptions?.reasoning === undefined && events.at(-1)?.type === "done", `calls=${calls.same?.length}, reasoning=${fallbackOptions?.reasoning}, last=${events.at(-1)?.type}`);
  ok("same-provider fallback re-resolves canonical target auth/headers", fallbackOptions?.apiKey === "same-configured-key" && fallbackOptions.headers?.["x-same"] === "configured");
  ok("same-provider fallback isolates source credentials and provider options", !fallbackOptions?.headers?.authorization && !("SAME_SOURCE_SECRET" in (fallbackOptions?.env ?? {})) && !fallbackOptions?.headers?.["x-source-only"] && !fallbackOptions?.headers?.["x-source-transform"] && fallbackOptions?.sourceProviderOption === undefined);
  release();
  __configureFallbackModelsForTests([]);
}

section("manual model selection and wait interruption");
{
  type Handler = (event: any, ctx: ExtensionContext) => unknown;
  const handlers = new Map<string, Handler>();
  const top = { provider: "manual", id: "top", api: "openai-completions" } as Model<Api>;
  const chosen = { ...top, id: "chosen" };
  const outside = { ...top, id: "outside" };
  const ctx = {
    model: top,
    ui: { notify: () => undefined, setWorkingMessage: () => undefined, setStatus: () => undefined },
  } as unknown as ExtensionContext;
  const select = async (model: Model<Api>, source = "set") => {
    (ctx as { model: Model<Api> }).model = model;
    await handlers.get("model_select")!({ model, source }, ctx);
  };
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    getThinkingLevel: () => "off",
    setThinkingLevel: () => undefined,
    setModel: async (model: Model<Api>) => { await select(model); return true; },
    appendEntry: () => undefined,
    events: { emit: () => undefined, on: () => () => undefined },
  } as unknown as ExtensionAPI;
  let calls: string[] = [];
  let failure: string | undefined;
  const delegate = ((model: Model<Api>) => {
    calls.push(model.id);
    return streamFrom([startEvent(model), failure && model.id !== "top"
      ? errorEvent(model, failure) : doneEvent(model)]);
  }) as Parameters<typeof streamWithLimitsRetry>[1];
  const request = async () => {
    calls = [];
    const events = await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, ctx.model!, context));
    return { trace: calls.join(","), events };
  };
  const configure = () => {
    __configureFallbackModelsForTests([{ model: top }, { model: chosen }], ctx);
    state.primaryModel = top;
    failure = undefined;
  };
  limitsWaitExtension(pi);
  try {
    configure();
    await select(chosen, "restore");
    ok("a restored startup model stays first without a manual override", (await request()).trace === "chosen"
      && state.manualModelOverride === undefined);
    await select(chosen, "cycle");
    ok("keyboard model cycling also creates a manual priority override", (await request()).trace === "chosen");
    for (const model of [chosen, outside]) {
      configure();
      await select(model);
      ok(`manual ${model.id} takes precedence over healthy top model`, (await request()).trace === model.id);
      state.rateLimitMemory.set("manual/top", {
        reason: "rate-limit", limitedAt: Date.now() - 60_001, deadline: Date.now() + 60_000,
      });
      ok(`manual ${model.id} suppresses higher-priority probes across calls`, (await request()).trace === model.id);
      state.rateLimitMemory.clear();
      failure = "HTTP 429 retry-after 60";
      const fallback = await request();
      ok(`manual ${model.id} failure restores configured priority`, fallback.trace === `${model.id},top`
        && ctx.model === top && !state.manualModelOverride);
      failure = undefined;
      state.rateLimitMemory.clear();
      ok(`recovered manual ${model.id} does not reclaim priority after failover`, (await request()).trace === "top");
    }

    configure();
    await select(chosen);
    failure = "unknown provider error";
    __setNonRetryableTuningForTests(1, 0);
    ok("exhausted unknown error also releases manual priority", (await request()).trace === "chosen,top");

    configure();
    for (const model of [top, chosen]) state.rateLimitMemory.set(`manual/${model.id}`, {
      reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 60_000,
    });
    calls = [];
    const controller = new AbortController();
    const safety = setTimeout(() => controller.abort(), 2_000);
    try {
      const pending = collect(streamWithLimitsRetry({} as ModelRuntime, delegate, top, context, { signal: controller.signal }));
      ok("manual-selection test starts in an all-blocked wait", state.activeWaitSkips.size > 0 && calls.length === 0);
      await select(chosen);
      const events = await pending;
      ok("model selection wakes wait and tries the exact chosen model immediately", calls.join(",") === "chosen"
        && events.at(-1)?.type === "done" && state.manualModelOverride === chosen);
    } finally { controller.abort(); clearTimeout(safety); }

    // An old in-flight failure must not overwrite the availability of a newer
    // explicit selection, including selecting the same model again.
    for (const staleError of ["HTTP 429 retry-after 60", "unknown provider error"]) {
      configure();
      await select(chosen);
      const delayed = createAssistantMessageEventStream();
      const retry = createAssistantMessageEventStream();
      let onRetry!: () => void;
      const retryStarted = new Promise<void>((resolve) => { onRetry = resolve; });
      let first = true;
      const pending = collect(streamWithLimitsRetry({} as ModelRuntime, (() => {
        if (first) { first = false; return delayed; }
        onRetry();
        return retry;
      }) as typeof delegate, chosen, context));
      await select(chosen);
      await request();
      delayed.push(errorEvent(chosen, staleError));
      delayed.end();
      await retryStarted;
      // Assert before the old request succeeds, which could clear stale memory.
      const unblocked = !state.rateLimitMemory.has("manual/chosen") && !state.nonRetryableFailureMemory.has("manual/chosen");
      const concurrent = await request();
      ok(`stale ${staleError} cannot revoke or block a newer selection`, state.manualModelOverride === chosen
        && unblocked && concurrent.trace === "chosen");
      retry.push(doneEvent(chosen));
      retry.end();
      await pending;
    }
  } finally {
    await handlers.get("session_shutdown")!({}, ctx);
    __configureFallbackModelsForTests([]);
    state.extensionApi = undefined;
    __setNonRetryableTuningForTests(1_000_000, 5_000);
  }
}

section("configured model priority and higher-priority probing");
{
  const previousCtx = state.sharedCtx;
  const previousApi = state.extensionApi;
  const previousPrimary = state.primaryModel;
  const makeProbesDue = () => {
    for (const limit of state.rateLimitMemory.values()) {
      limit.limitedAt = Date.now() - 60_001;
      delete limit.lastProbeAt;
    }
  };
  const model = (id: string) => ({ provider: "prio", id, api: "openai-completions" } as Model<Api>);
  const primary = model("primary");
  const second = model("second");
  const third = model("third");
  const status: Record<string, "ok" | "limited"> = { primary: "ok", second: "ok", third: "ok" };
  let calls: string[] = [];
  const probeNotes: string[] = [];
  const mutableCtx = {
    model: primary,
    ui: {
      notify: (message: string) => { probeNotes.push(message); },
      setWorkingMessage: () => undefined,
      setStatus: () => undefined,
      getEditorText: () => "",
      onTerminalInput: () => () => undefined,
    },
  } as unknown as ExtensionContext;
  const setCurrent = (next: Model<Api>) => { (mutableCtx as unknown as { model: Model<Api> }).model = next; };
  const delegate = ((requested: Model<Api>) => {
    calls.push(requested.id);
    return status[requested.id] === "ok"
      ? streamFrom([startEvent(requested), doneEvent(requested)])
      : streamFrom([startEvent(requested), errorEvent(requested, "HTTP 429 rate_limit_error")]);
  }) as Parameters<typeof streamWithLimitsRetry>[1];
  const request = async (from: Model<Api>) => {
    calls = [];
    const events = await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, from, context));
    return { trace: calls.join(","), events };
  };
  const configure = (fallbacks: Model<Api>[], probeMs: number) => {
    __configureFallbackModelsForTests(fallbacks.map((entry) => ({ model: entry })), mutableCtx);
    __setProbeIntervalForTests(probeMs);
    state.primaryModel = primary;
    setCurrent(primary);
    state.rateLimitMemory.clear();
    state.nonRetryableFailureMemory.clear();
  };

  state.extensionApi = {
    setModel: async (next: Model<Api>) => { setCurrent(next); return true; },
    setThinkingLevel: () => undefined,
  } as unknown as typeof state.extensionApi;

  {
    // Probing disabled: priority must still be re-evaluated per request, so an
    // expired limit alone brings work back to the top model.
    configure([second], 0);
    status.primary = "limited";
    const fellBack = await request(primary);
    const committedFallback = mutableCtx.model;
    const stuck = await request(mutableCtx.model!);
    status.primary = "ok";
    state.rateLimitMemory.get("prio/primary")!.deadline = Date.now() - 1;
    const recovered = await request(mutableCtx.model!);
    ok(
      "a rate-limited primary hands over to the next configured model",
      fellBack.trace === "primary,second" && committedFallback === second
        && fellBack.events.at(-1)?.type === "done",
      `trace=${fellBack.trace}, committed=${committedFallback?.id}`,
    );
    ok(
      "a lower-priority model keeps serving only while the primary is known limited",
      stuck.trace === "second",
      `trace=${stuck.trace}`,
    );
    ok(
      "work returns to the primary on the first request after its limit expires",
      recovered.trace === "primary" && mutableCtx.model === primary,
      `trace=${recovered.trace}, current=${mutableCtx.model?.id}`,
    );
  }

  for (const failure of [
    "HTTP 429 retry-after-ms 4711000",
    "HTTP 429 retry-after 76111",
    "HTTP 429 retry in 2h",
    "rate_limit_error reset after 1h18m31s",
  ]) {
    configure([primary, second], 60_000);
    const events = await collect(streamWithLimitsRetry({} as ModelRuntime, ((requested: Model<Api>) => {
      if (requested === primary) throw new Error(failure);
      return streamFrom([doneEvent(requested)]);
    }) as typeof delegate, primary, context));
    const limit = state.rateLimitMemory.get("prio/primary")!;
    limit.limitedAt = Date.now() - 120_000;
    const blocked = blockedState(primary)!;
    const continued = await request(second);
    ok(`explicit timing blocks probes until reset: ${failure}`,
      events.at(-1)?.type === "done" && limit.explicitDeadline === true
        && blocked.probeAt === limit.deadline && earliestCandidateWakeup(primary) === limit.deadline
        && continued.trace === "second");
    limit.deadline = Date.now() - 1;
    status.primary = "ok";
    ok(`explicit deadline expiry restores normal priority: ${failure}`, (await request(second)).trace === "primary");
  }

  {
    // Without provider timing the deadline is only an estimate, so a still-limited primary
    // is re-probed and reclaimed as soon as it actually answers.
    configure([second], 60_000);
    status.primary = "limited";
    const fellBack = await request(primary);
    const beforeProbe = await request(mutableCtx.model!);
    makeProbesDue();
    status.primary = "ok";
    const probed = await request(mutableCtx.model!);
    const afterProbe = await request(mutableCtx.model!);
    ok(
      "a due probe reclaims the primary long before its remembered deadline",
      fellBack.trace === "primary,second" && beforeProbe.trace === "second"
        && probed.trace === "primary" && mutableCtx.model === primary
        && !state.rateLimitMemory.has("prio/primary") && afterProbe.trace === "primary",
      `fellBack=${fellBack.trace}, beforeProbe=${beforeProbe.trace}, probed=${probed.trace}, afterProbe=${afterProbe.trace}`,
    );
  }

  {
    // A failed probe must cost one request, then postpone the next probe.
    configure([second], 60_000);
    status.primary = "limited";
    await request(primary);
    makeProbesDue();
    probeNotes.length = 0;
    const failedProbe = await request(mutableCtx.model!);
    const postponed = await request(mutableCtx.model!);
    ok("failed rate-limit probes are invisible", probeNotes.length === 0, probeNotes.join("\n"));
    ok(
      "a failed probe falls back again and postpones the next probe",
      failedProbe.trace === "primary,second" && postponed.trace === "second"
        && failedProbe.events.at(-1)?.type === "done",
      `failedProbe=${failedProbe.trace}, postponed=${postponed.trace}`,
    );
  }

  {
    // Strict ordering: recovery jumps as high as possible, never sideways.
    configure([second, third], 60_000);
    status.primary = "limited";
    status.second = "limited";
    const fellBack = await request(primary);
    makeProbesDue();
    status.second = "ok";
    const climbed = await request(mutableCtx.model!);
    ok(
      "recovery climbs to the highest available model instead of staying lower",
      fellBack.trace === "primary,second,third" && climbed.trace === "primary,second"
        && mutableCtx.model === second,
      `fellBack=${fellBack.trace}, climbed=${climbed.trace}, current=${mutableCtx.model?.id}`,
    );
    status.second = "ok";
  }

  {
    configure([second], 60_000);
    for (const entry of [primary, second]) state.rateLimitMemory.set(`prio/${entry.id}`, {
      reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 3_600_000,
    });
    calls = [];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    try {
      const pending = collect(streamWithLimitsRetry({} as ModelRuntime, delegate, primary, context, { signal: controller.signal }));
      ok("all-blocked initial request waits without invoking a provider", calls.length === 0 && state.activeWaitSkips.size > 0);
      controller.abort();
      const events = await pending;
      ok("all-blocked wait has bounded cancellation", events.at(-1)?.type === "error" && calls.length === 0);
    } finally { clearTimeout(timeout); controller.abort(); }
  }

  for (const explicitDeadline of [false, true]) {
    configure([primary, second], 60_000);
    const controller = new AbortController();
    const safety = setTimeout(() => controller.abort(), 2_000);
    mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    try {
      for (const entry of [primary, second]) state.rateLimitMemory.set(`prio/${entry.id}`, {
        reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 3_600_000, explicitDeadline,
      });
      status.primary = "ok";
      calls = [];
      const pending = collect(streamWithLimitsRetry({} as ModelRuntime, delegate, primary, context, { signal: controller.signal }));
      mock.timers.tick(59_999);
      ok(`all-blocked wait invokes no provider before the probe interval (explicit=${explicitDeadline})`, calls.length === 0);
      if (explicitDeadline) {
        mock.timers.tick(3_540_000);
        ok("all-blocked explicit deadlines prevent probes until one millisecond before reset", calls.length === 0);
      }
      mock.timers.tick(1);
      const events = await pending;
      ok(`all-blocked wait wakes at ${explicitDeadline ? "the provider deadline" : "the early probe"}`, calls.join(",") === "primary" && events.at(-1)?.type === "done");
    } finally { controller.abort(); mock.timers.reset(); clearTimeout(safety); }
  }

  {
    configure([second], 60_000);
    const limit: RateLimitMemory = {
      reason: "rate-limit",
      limitedAt: Date.now(),
      deadline: Date.now() + 3_600_000,
    };
    state.rateLimitMemory.set("prio/primary", limit);
    const blocked = blockedState(primary)!;
    const wakeup = earliestCandidateWakeup(primary)!;
    ok(
      "a pending probe defines the wakeup time instead of the remembered deadline",
      isModelBlocked(primary) && !isModelBlocked(second)
        && blocked.probeAt - Date.now() <= 60_000 && wakeup === blocked.probeAt
        && blocked.deadline === limit.deadline
        && nextAttemptCandidate(primary)?.entry.model === second,
      `probeIn=${blocked.probeAt - Date.now()}, wakeupIn=${wakeup - Date.now()}`,
    );
    limit.limitedAt = Date.now() - 60_001;
    delete limit.lastProbeAt;
    ok(
      "probe selection is pure and does not consume the due probe",
      nextAttemptCandidate(primary)?.entry.model === primary
        && nextAttemptCandidate(primary)?.entry.model === primary && limit.lastProbeAt === undefined,
    );
    __setProbeIntervalForTests(0);
    ok(
      "probing can be disabled entirely",
      probeIntervalMs() === 0 && blockedState(primary)?.probeAt === blockedState(primary)?.deadline
        && nextAttemptCandidate(primary)?.entry.model === second,
    );
  }

  {
    configure([second, primary, third], 60_000);
    status.primary = "ok";
    status.second = "ok";
    const preferred = await request(primary);
    ok("a startup model listed lower stays first without duplicates", preferred.trace === "primary"
      && mutableCtx.model === primary
      && candidateOrder(primary).map((entry) => entry.model.id).join(",") === "primary,second,third");
    ok("a healthy listed startup model stays first across calls", (await request(primary)).trace === "primary");
    status.primary = "limited";
    ok("a listed startup model falls back only after failing", (await request(primary)).trace === "primary,second");
    ok("a limited listed startup model lets the fallback keep serving", (await request(second)).trace === "second");
    status.primary = "ok";
    state.rateLimitMemory.get("prio/primary")!.deadline = Date.now() - 1;
    ok("a recovered listed startup model reclaims first priority", (await request(second)).trace === "primary"
      && mutableCtx.model === primary);
    configure([second, third], 60_000);
    status.primary = "ok";
    ok("an explicit out-of-list selection stays first", (await request(primary)).trace === "primary");
    calls = [];
    await collect(streamWithLimitsRetry({} as ModelRuntime, ((requested: Model<Api>) => {
      calls.push(requested.id);
      return streamFrom([doneEvent(requested)]);
    }) as typeof delegate, model("unrelated"), context));
    ok("unrelated calls are never routed through the fallback list", calls.join(",") === "unrelated");
  }

  {
    configure([primary, second], 60_000);
    const limit: RateLimitMemory = { reason: "rate-limit", limitedAt: Date.now() - 60_001, deadline: Date.now() + 3_600_000 };
    state.rateLimitMemory.set("prio/primary", limit);
    const controller = new AbortController();
    controller.abort();
    calls = [];
    const selected = initialAttempt(primary);
    await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, primary, context, { signal: controller.signal }));
    ok("pre-cancelled calls and initial selection do not reserve probes", selected?.model === primary && calls.length === 0 && limit.lastProbeAt === undefined);
  }

  for (const failure of ["HTTP 403 Forbidden", "fetch failed", "unclassified provider failure"]) {
    configure([primary, second], 60_000);
    probeNotes.length = 0;
    state.rateLimitMemory.set("prio/primary", { reason: "rate-limit", limitedAt: Date.now() - 60_001, deadline: Date.now() + 3_600_000 });
    calls = [];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_000);
    try {
      const events = await collect(streamWithLimitsRetry({} as ModelRuntime, ((requested: Model<Api>) => {
        calls.push(requested.id);
        if (requested === primary) throw new Error(failure);
        return streamFrom([doneEvent(requested)]);
      }) as typeof delegate, second, context, { signal: controller.signal }));
      ok(`failed probe is invisible: ${failure}`, probeNotes.length === 0, probeNotes.join("\n"));
      ok(`failed probe bypasses normal retry loops: ${failure}`, calls.join(",") === "primary,second" && events.at(-1)?.type === "done"
        && nextAttemptCandidate(primary)?.entry.model === second);
    } finally { clearTimeout(timeout); controller.abort(); }
  }

  {
    configure([primary, second, third], 60_000);
    state.rateLimitMemory.set("prio/primary", { reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 3_600_000 });
    calls = [];
    const controller = new AbortController();
    const safety = setTimeout(() => controller.abort(), 2_000);
    try {
      const events = await collect(streamWithLimitsRetry({} as ModelRuntime, ((requested: Model<Api>, _context: Context, options?: ModelsSimpleStreamOptions) => {
        calls.push(requested.id);
        if (requested === second) {
          makeProbesDue();
          return streamFrom([errorEvent(requested, "HTTP 429 retry-after 3600")]);
        }
        if (requested === third) return streamFrom([doneEvent(requested)]);
        const stream = createAssistantMessageEventStream();
        void (async () => {
          try {
            await options?.onResponse?.({ status: 403, headers: {} }, requested);
            stream.push(errorEvent(requested, "HTTP 403 persistent"));
          }
          catch (error) { stream.push(errorEvent(requested, String(error))); }
          finally { stream.end(); }
        })();
        return stream;
      }) as typeof delegate, second, context, { signal: controller.signal }));
      ok("a probe selected after fallback failure retains identity through canonical HTTP 403", calls.join(",") === "second,primary,third" && events.at(-1)?.type === "done");
    } finally { controller.abort(); clearTimeout(safety); }
  }

  for (const failure of ["Operation aborted", "prompt is too long: 200000 tokens > 100000 maximum"]) {
    configure([primary, second], 60_000);
    state.rateLimitMemory.set("prio/primary", { reason: "rate-limit", limitedAt: Date.now() - 60_001, deadline: Date.now() + 3_600_000 });
    calls = [];
    const events = await collect(streamWithLimitsRetry({} as ModelRuntime, ((requested: Model<Api>) => {
      calls.push(requested.id);
      return streamFrom([errorEvent(requested, failure)]);
    }) as typeof delegate, primary, context));
    ok(`probe preserves terminal handling: ${failure}`, calls.join(",") === "primary" && events.at(-1)?.type === "error");
  }

  {
    configure([primary, second], 60_000);
    state.rateLimitMemory.set("prio/primary", { reason: "rate-limit", limitedAt: Date.now() - 60_001, deadline: Date.now() + 3_600_000 });
    const held = createAssistantMessageEventStream();
    const traces: string[] = [];
    const concurrent = ((requested: Model<Api>) => {
      traces.push(requested.id);
      return requested === primary ? held : streamFrom([doneEvent(requested)]);
    }) as typeof delegate;
    const older = collect(streamWithLimitsRetry({} as ModelRuntime, concurrent, primary, context));
    await collect(streamWithLimitsRetry({} as ModelRuntime, concurrent, primary, context));
    ok("concurrent calls reserve a due probe only once", traces.join(",") === "primary,second");
    const newerLimit: RateLimitMemory = { reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 3_600_000 };
    const newerFreeze = { failedAt: Date.now(), deadline: Date.now() + 3_600_000, errorMessage: "new failure" };
    state.rateLimitMemory.set("prio/primary", newerLimit);
    state.nonRetryableFailureMemory.set("prio/primary", newerFreeze);
    held.push(doneEvent(primary));
    held.end();
    await older;
    ok("older successful output cannot clear newer concurrent limit or freeze", state.rateLimitMemory.get("prio/primary") === newerLimit
      && state.nonRetryableFailureMemory.get("prio/primary") === newerFreeze);
  }

  {
    configure([primary, second], 60_000);
    state.rateLimitMemory.set("prio/primary", { reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 3_600_000 });
    const held = createAssistantMessageEventStream();
    calls = [];
    const stream = streamWithLimitsRetry({} as ModelRuntime, ((requested: Model<Api>) => {
      calls.push(requested.id);
      return held;
    }) as typeof delegate, second, context);
    held.push(startEvent(second));
    held.push(textEvent(second));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    makeProbesDue();
    held.push(doneEvent(second));
    held.end();
    await iterator.next();
    ok("a probe becoming due never interrupts a committed fallback stream", calls.join(",") === "second");
    status.primary = "ok";
    ok("the next LLM call reclaims the highest due model", (await request(second)).trace === "primary");
  }

  {
    const previousFreeze = process.env.PI_LIMITS_WAIT_FREEZING_ENABLED;
    const previousAttempts = state.nonRetryableMaxAttempts;
    const previousDelay = state.nonRetryableRetryDelayMs;
    const previousWaiting = state.waitingEnabled;
    process.env.PI_LIMITS_WAIT_FREEZING_ENABLED = "false";
    state.waitingEnabled = true;
    // Bound even a microtask hot loop: a timer alone cannot interrupt one.
    const boundedRequest = async (provider: typeof delegate, onImmediateRetry?: () => void) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_000);
      calls = [];
      try {
        return await collect(streamWithLimitsRetry({} as ModelRuntime, ((...args: Parameters<typeof delegate>) => {
          calls.push(args[0].id);
          if (calls.length >= 8) controller.abort();
          return provider.call({} as ModelRuntime, ...args);
        }) as typeof delegate, second, context, { signal: controller.signal }, undefined, onImmediateRetry ? {
          periodId: "competing-probe",
          events: { emit: () => undefined, on: () => () => undefined },
          beginRetry: () => undefined,
          completeRetry: () => undefined,
          recordWait: () => undefined,
          recordImmediateRetry: onImmediateRetry,
          recordReason: () => undefined,
          finalize: () => undefined,
        } : undefined));
      } finally { controller.abort(); clearTimeout(timer); }
    };
    try {
      for (const thirdSucceeds of [true, false]) {
        configure([primary, second, third], 60_000);
        __setNonRetryableTuningForTests(1, 0);
        state.rateLimitMemory.set("prio/primary", { reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 3_600_000 });
        const events = await boundedRequest(((requested: Model<Api>) => streamFrom([
          requested === third && thirdSucceeds ? doneEvent(requested) : errorEvent(requested, "unknown provider failure"),
        ])) as typeof delegate);
        const terminal = events.at(-1);
        ok(`no-freeze exhaustion skips blocked top and exhausted second (${thirdSucceeds ? "third succeeds" : "terminal exhaustion"})`,
          calls.join(",") === "second,third" && (thirdSucceeds ? terminal?.type === "done" : terminal?.type === "error" && terminal.reason === "error")
          && state.nonRetryableFailureMemory.size === 0 && state.activeWaitSkips.size === 0,
          `trace=${calls.join(",")}`);
      }

      {
        configure([primary, second, third], 60_000);
        __setNonRetryableTuningForTests(1, 0);
        const limit: RateLimitMemory = { reason: "rate-limit", limitedAt: Date.now(), deadline: Date.now() + 3_600_000 };
        state.rateLimitMemory.set("prio/primary", limit);
        const events = await boundedRequest(((requested: Model<Api>) => {
          if (requested === second) {
            makeProbesDue();
            return streamFrom([errorEvent(requested, "unknown provider failure")]);
          }
          return streamFrom([doneEvent(requested)]);
        }) as typeof delegate, () => {
          // Simulate another caller reserving top after selection but before invocation.
          limit.lastProbeAt = Date.now();
        });
        ok("invocation-time re-selection excludes exhausted candidates after a competing probe reservation",
          calls.join(",") === "second,third" && events.at(-1)?.type === "done", `trace=${calls.join(",")}`);
      }

      for (const failure of ["HTTP 403 Forbidden", "unknown provider failure"]) {
        configure([primary, second, third], 60_000);
        __setNonRetryableTuningForTests(999_999, 0);
        const limit: RateLimitMemory = { reason: "rate-limit", limitedAt: Date.now() - 60_001, deadline: Date.now() + 3_600_000 };
        const deadline = limit.deadline;
        state.rateLimitMemory.set("prio/primary", limit);
        const events = await boundedRequest(((requested: Model<Api>) => streamFrom([
          requested === primary ? errorEvent(requested, failure) : doneEvent(requested),
        ])) as typeof delegate);
        ok(`no-freeze failed probe postpones without freezing or retry budget: ${failure}`,
          calls.join(",") === "primary,second" && events.at(-1)?.type === "done"
          && state.nonRetryableFailureMemory.size === 0 && limit.deadline === deadline
          && limit.lastProbeAt !== undefined && nextAttemptCandidate(primary)?.entry.model === second,
          `trace=${calls.join(",")}`);
        // A later request can probe again; request-local exhaustion must not stick.
        limit.lastProbeAt = Date.now() - 60_001;
        const recovered = await boundedRequest(((requested: Model<Api>) => streamFrom([doneEvent(requested)])) as typeof delegate);
        ok(`no-freeze probe exhaustion is request-local: ${failure}`, calls.join(",") === "primary" && recovered.at(-1)?.type === "done");
      }

      configure([primary, second, third], 60_000);
      __setNonRetryableTuningForTests(1, 0);
      state.rateLimitMemory.set("prio/primary", { reason: "rate-limit", limitedAt: Date.now() - 60_001, deadline: Date.now() + 3_600_000 });
      const events = await boundedRequest(((requested: Model<Api>) => streamFrom([errorEvent(requested, "HTTP 403 Forbidden")])) as typeof delegate);
      const terminal = events.at(-1);
      ok("no-freeze failed probe plus exhausted fallbacks terminates without a freeze or wait",
        calls.join(",") === "primary,second,third" && terminal?.type === "error" && terminal.reason === "error"
        && state.nonRetryableFailureMemory.size === 0 && state.activeWaitSkips.size === 0,
        `trace=${calls.join(",")}`);
    } finally {
      if (previousFreeze === undefined) delete process.env.PI_LIMITS_WAIT_FREEZING_ENABLED;
      else process.env.PI_LIMITS_WAIT_FREEZING_ENABLED = previousFreeze;
      __setNonRetryableTuningForTests(previousAttempts, previousDelay);
      state.waitingEnabled = previousWaiting;
    }
  }

  {
    const previousEnv = process.env.PI_LIMITS_WAIT_PROBE_INTERVAL;
    process.env.PI_LIMITS_WAIT_PROBE_INTERVAL = "3";
    loadUnknownErrorRetrySettings();
    const envApplied = state.probeIntervalMs === 3_000 && configuredProbeIntervalMs(10) === 3_000;
    delete process.env.PI_LIMITS_WAIT_PROBE_INTERVAL;
    const settingApplied = configuredProbeIntervalMs(10) === 10_000 && configuredProbeIntervalMs() === 60_000;
    ok(
      "the probe interval is configurable by environment and settings file",
      envApplied && settingApplied
        && parseProbeIntervalSeconds({ "probe-interval-seconds": 7 }) === 7
        && parseProbeIntervalSeconds({ probeIntervalSeconds: "9" }) === 9
        && parseProbeIntervalSeconds({}) === undefined,
    );
    const invalid = [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "Infinity", "1.5", "99999999999999999999999999999"];
    ok("probe settings reject fractional, infinite, negative and unsafe values", invalid.every((value) => parseProbeIntervalSeconds({ "probe-interval-seconds": value }) === undefined)
      && [1.5, Infinity, -1, Number.MAX_SAFE_INTEGER + 1].every((value) => configuredProbeIntervalMs(value) === 60_000));
    const cap = 2_147_483_000;
    const fileCapped = configuredProbeIntervalMs(Number.MAX_SAFE_INTEGER) === cap;
    process.env.PI_LIMITS_WAIT_PROBE_INTERVAL = String(Number.MAX_SAFE_INTEGER);
    const envCapped = configuredProbeIntervalMs(1) === cap;
    process.env.PI_LIMITS_WAIT_PROBE_INTERVAL = "Infinity";
    const invalidEnvFallback = configuredProbeIntervalMs(7) === 7_000;
    process.env.PI_LIMITS_WAIT_PROBE_INTERVAL = "0";
    ok("probe interval applies the same timer cap to file and environment and supports zero override", fileCapped && envCapped && invalidEnvFallback && configuredProbeIntervalMs(7) === 0);
    if (previousEnv === undefined) delete process.env.PI_LIMITS_WAIT_PROBE_INTERVAL;
    else process.env.PI_LIMITS_WAIT_PROBE_INTERVAL = previousEnv;
    loadUnknownErrorRetrySettings();
  }

  __configureFallbackModelsForTests([]);
  state.rateLimitMemory.clear();
  state.nonRetryableFailureMemory.clear();
  state.expectedModelSelections.clear();
  state.sharedCtx = previousCtx;
  state.extensionApi = previousApi;
  state.primaryModel = previousPrimary;
}

section("user model changes during retry");
{
  const oldModel = { provider: "selection-change", id: "old", api: "openai-completions" } as Model<Api>;
  const newModel = { provider: "selection-change", id: "new", api: "openai-completions" } as Model<Api>;
  const calls: string[] = [];
  const previousCtx = state.sharedCtx;
  const previousPrimary = state.primaryModel;
  const previousGeneration = state.userModelSelectionGeneration;
  const mutableCtx = {
    model: oldModel,
    ui: {
      notify: () => undefined,
      setWorkingMessage: () => undefined,
      getEditorText: () => "",
      onTerminalInput: () => () => undefined,
    },
  } as unknown as ExtensionContext;
  state.sharedCtx = mutableCtx;
  state.primaryModel = oldModel;
  state.userModelSelectionGeneration = 0;

  const delegate = ((model: Model<Api>) => {
    calls.push(model.id);
    if (model.id === oldModel.id) {
      setTimeout(() => {
        (mutableCtx as unknown as { model: Model<Api> }).model = newModel;
        state.primaryModel = newModel;
        state.userModelSelectionGeneration++;
        for (const skip of [...state.activeWaitSkips]) skip();
      }, 5);
      return streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 60")]);
    }
    return streamFrom([startEvent(model), doneEvent(model)]);
  }) as Parameters<typeof streamWithLimitsRetry>[1];

  const events = await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, oldModel, context));
  ok("a model change wakes the wait and retries with the newly selected model", calls.join(",") === "old,new" && events.at(-1)?.type === "done", `calls=${calls.join(",")}`);

  state.sharedCtx = previousCtx;
  state.primaryModel = previousPrimary;
  state.userModelSelectionGeneration = previousGeneration;
  state.activeWaitSkips.clear();
}

section("concurrent model selection tracking");
{
  const first = mockSelectionModel("first");
  const second = mockSelectionModel("second");
  const unrelated = mockSelectionModel("unrelated");
  const cancelFirst = expectModelSelection(first);
  const cancelSecond = expectModelSelection(second);
  const consumedOutOfOrder = consumeExpectedModelSelection(second)
    && !consumeExpectedModelSelection(unrelated)
    && consumeExpectedModelSelection(first);
  ok("tracks concurrent expected selections by model despite out-of-order events", consumedOutOfOrder && state.expectedModelSelections.size === 0);
  cancelFirst();
  cancelSecond();
}

section("reload ownership and pass-through");
{
  const calls: Record<string, ProviderCall[]> = {};
  let attempts = 0;
  const runtime = await createRuntime({
    owner(model) {
      attempts++;
      return attempts === 1
        ? streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 0.001")])
        : streamFrom([startEvent(model), doneEvent(model)]);
    },
  }, calls);
  const model = runtime.getModel("owner", "owner-model")!;
  const oldRelease = installModelRuntimeInterception();
  const newRelease = installModelRuntimeInterception();
  ok("old reload owner cannot clear the newer owner", oldRelease() === false);
  await collect(runtime.streamSimple(model, context));
  ok("new reload owner remains active", attempts === 2, `attempts=${attempts}`);
  ok("active owner cleanup succeeds", newRelease() === true);
  attempts = 0;
  const passThrough = await collect(runtime.streamSimple(model, context));
  ok("inert trampoline transparently delegates with no owner", attempts === 1 && passThrough.at(-1)?.type === "error");
}
{
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({
    takeover(model) { return streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 60")]); },
  }, calls);
  const model = runtime.getModel("takeover", "takeover-model")!;
  const oldRelease = installModelRuntimeInterception();
  const oldRequest = collect(runtime.streamSimple(model, context));
  while (!calls.takeover?.length) await new Promise((resolve) => setTimeout(resolve, 1));
  const newRelease = installModelRuntimeInterception();
  const oldEvents = await oldRequest;
  ok("ownership takeover aborts the previous owner's in-flight waits", endsAborted(oldEvents) && oldRelease() === false);
  newRelease();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  let modelMutations = 0;
  let staleResponses = 0;
  const notifications: string[] = [];
  const runtime = await createRuntime({
    insensitive(model, options) {
      const stream = createAssistantMessageEventStream();
      setTimeout(() => {
        void (async () => {
          await options?.onResponse?.({ status: 200, headers: {} }, model);
          stream.push(startEvent(model));
          stream.push(doneEvent(model));
          stream.end();
        })();
      }, 20);
      return stream;
    },
    insensitiveFallback(model) { return streamFrom([startEvent(model), doneEvent(model)]); },
  }, calls);
  const primary = runtime.getModel("insensitive", "insensitive-model")!;
  const fallback = runtime.getModel("insensitiveFallback", "insensitiveFallback-model")!;
  __configureFallbackModelsForTests(
    [{ model: fallback }],
    { ui: { notify: (text: string) => notifications.push(text) } } as unknown as Parameters<typeof __configureFallbackModelsForTests>[1],
  );
  state.extensionApi = {
    setModel: async () => { modelMutations++; return true; },
    setThinkingLevel: () => undefined,
  } as unknown as typeof state.extensionApi;
  const oldRelease = installModelRuntimeInterception();
  const oldRequest = collect(runtime.streamSimple(primary, context, { onResponse: () => { staleResponses++; } }));
  while (!calls.insensitive?.length) await new Promise((resolve) => setTimeout(resolve, 1));
  const newRelease = installModelRuntimeInterception();
  const oldEvents = await oldRequest;
  ok("abort-insensitive provider output after takeover cannot mutate model/UI or stale callbacks", endsAborted(oldEvents) && modelMutations === 0 && notifications.length === 0 && staleResponses === 0, `mutations=${modelMutations}, notifications=${notifications.length}, responses=${staleResponses}`);
  oldRelease();
  newRelease();
  state.extensionApi = undefined;
  __configureFallbackModelsForTests([]);
}

section("abort and commitment semantics");
{
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({ pre(model) { return streamFrom([startEvent(model), doneEvent(model)]); } }, calls);
  const model = runtime.getModel("pre", "pre-model")!;
  const release = installModelRuntimeInterception();
  const controller = new AbortController();
  controller.abort();
  const events = await collect(runtime.streamSimple(model, context, { signal: controller.signal }));
  ok("pre-abort never enters the provider", !calls.pre && endsAborted(events));
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  const controller = new AbortController();
  const runtime = await createRuntime({
    wait(model) {
      queueMicrotask(() => controller.abort());
      return streamFrom([startEvent(model), errorEvent(model, "HTTP 429 retry-after 60")]);
    },
  }, calls);
  const model = runtime.getModel("wait", "wait-model")!;
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(model, context, { signal: controller.signal }));
  ok("abort during retry wait is terminal and does not retry", calls.wait?.length === 1 && endsAborted(events));
  release();
}
{
  const calls: Record<string, ProviderCall[]> = {};
  const runtime = await createRuntime({
    committed(model) { return streamFrom([startEvent(model), textEvent(model), errorEvent(model, "HTTP 429 retry-after 0.001")]); },
    unused(model) { return streamFrom([startEvent(model), doneEvent(model)]); },
  }, calls);
  const primary = runtime.getModel("committed", "committed-model")!;
  const fallback = runtime.getModel("unused", "unused-model")!;
  __configureFallbackModelsForTests([{ model: fallback }]);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context));
  ok("never retries/falls back after substantive output", calls.committed?.length === 1 && !calls.unused && events.at(-1)?.type === "error");
  release();
  __configureFallbackModelsForTests([]);
}
{
  __setNonRetryableTuningForTests(1, 0);
  const calls: Record<string, ProviderCall[]> = {};
  const controller = new AbortController();
  let providerCalls = 0;
  const fail = (model: Model<Api>) => {
    providerCalls++;
    if (providerCalls === 2) setTimeout(() => controller.abort(), 5);
    return streamFrom([startEvent(model), errorEvent(model, "HTTP 400 persistent")]);
  };
  const previousFreezing = process.env.PI_LIMITS_WAIT_FREEZING_ENABLED;
  process.env.PI_LIMITS_WAIT_FREEZING_ENABLED = "true";
  const runtime = await createRuntime({ frozenA: fail, frozenB: fail }, calls);
  const primary = runtime.getModel("frozenA", "frozenA-model")!;
  const fallback = runtime.getModel("frozenB", "frozenB-model")!;
  __configureFallbackModelsForTests([{ model: fallback }]);
  const release = installModelRuntimeInterception();
  const events = await collect(runtime.streamSimple(primary, context, { signal: controller.signal }));
  ok("abort while all candidates are frozen emits aborted", providerCalls === 2 && endsAborted(events), `calls=${providerCalls}`);
  if (previousFreezing === undefined) delete process.env.PI_LIMITS_WAIT_FREEZING_ENABLED;
  else process.env.PI_LIMITS_WAIT_FREEZING_ENABLED = previousFreezing;
  release();
  __configureFallbackModelsForTests([]);
  __setNonRetryableTuningForTests(3, 2);
}

section("end-to-end HTTP priority recovery");
{
  const requests: string[] = [];
  const limited = new Set<string>(["top"]);
  const sse = (id: string) => [
    `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: `${id}-model`, choices: [{ index: 0, delta: { role: "assistant", content: id }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: `${id}-model`, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  const server = createServer((request, response) => {
    const id = request.url?.includes("/top/") ? "top" : "spare";
    requests.push(id);
    if (limited.has(id)) {
      // An explicit one-hour reset must suppress early probes.
      response.writeHead(429, { "content-type": "application/json", "retry-after": "3600" });
      response.end(JSON.stringify({ error: { message: "limited", type: "rate_limit_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(sse(id));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previousCtx = state.sharedCtx;
  const previousApi = state.extensionApi;
  const previousPrimary = state.primaryModel;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
    for (const id of ["top", "spare"] as const) {
      runtime.registerProvider(id, {
        baseUrl: `http://127.0.0.1:${address.port}/${id}/v1`,
        apiKey: `${id}-key`,
        api: "openai-completions",
        models: [{
          id: `${id}-model`, name: `${id} model`, reasoning: false, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096,
        }],
      });
    }
    const top = runtime.getModel("top", "top-model")!;
    const spare = runtime.getModel("spare", "spare-model")!;
    const httpCtx = { model: top, ui: { notify: () => undefined, setWorkingMessage: () => undefined } } as unknown as ExtensionContext;
    __configureFallbackModelsForTests([{ model: top }, { model: spare }], httpCtx);
    __setProbeIntervalForTests(60_000);
    state.primaryModel = top;
    state.extensionApi = {
      setModel: async (next: Model<Api>) => { (httpCtx as unknown as { model: Model<Api> }).model = next; return true; },
      setThinkingLevel: () => undefined,
    } as unknown as typeof state.extensionApi;
    const release = installModelRuntimeInterception();
    const ask = async (text: string) => {
      requests.length = 0;
      const events = await collect(runtime.streamSimple(httpCtx.model!, { messages: [{ role: "user", content: text, timestamp: Date.now() }] }, {
        maxRetries: 0,
        signal: AbortSignal.timeout(5_000),
      }));
      return { trace: requests.join(","), last: events.at(-1)?.type, model: httpCtx.model?.id };
    };

    const first = await ask("one");
    const second = await ask("two");
    for (const limit of state.rateLimitMemory.values()) limit.limitedAt = Date.now() - 60_001;
    limited.delete("top");
    const stillBlocked = await ask("before reset");
    ok("real HTTP Retry-After prevents early probes even after the probe interval",
      stillBlocked.trace === "spare" && state.rateLimitMemory.get("top/top-model")?.explicitDeadline === true);
    state.rateLimitMemory.get("top/top-model")!.deadline = Date.now() - 1;
    const third = await ask("three");
    const fourth = await ask("four");
    ok(
      "over real HTTP a 429'd top model hands over and takes traffic back after reset",
      first.trace === "top,spare" && first.model === "spare-model"
        && second.trace === "spare" && second.model === "spare-model"
        && third.trace === "top" && third.model === "top-model"
        && fourth.trace === "top" && fourth.last === "done",
      `first=${first.trace}/${first.model}, second=${second.trace}, third=${third.trace}/${third.model}, fourth=${fourth.trace}`,
    );
    release();
  } finally {
    __configureFallbackModelsForTests([]);
    state.rateLimitMemory.clear();
    state.expectedModelSelections.clear();
    state.sharedCtx = previousCtx;
    state.extensionApi = previousApi;
    state.primaryModel = previousPrimary;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

section("structured status channel and out-of-band skip");
{
  type StatusEntry = { key: string; text: string | undefined };
  type Note = { message: string; type?: string };
  const jsonEntries = (entries: StatusEntry[]) => entries.filter((entry) => entry.key === LIVELINESS_JSON_STATUS_KEY);
  const proseEntries = (entries: StatusEntry[]) => entries.filter((entry) => entry.key === LIVELINESS_STATUS_KEY);
  const frames = (entries: StatusEntry[]): LimitsWaitStatusPayload[] => jsonEntries(entries)
    .filter((entry) => typeof entry.text === "string")
    .map((entry) => JSON.parse(entry.text as string) as LimitsWaitStatusPayload);
  const makeCtx = (entries: StatusEntry[], notes: Note[], mode = "rpc") => ({
    cwd: process.cwd(),
    mode,
    hasUI: true,
    isProjectTrusted: () => true,
    ui: {
      notify: (message: string, type?: string) => { notes.push({ message, type }); },
      setStatus: (key: string, text: string | undefined) => { entries.push({ key, text }); },
      setWorkingMessage: () => undefined,
      onTerminalInput: () => () => undefined,
    },
  } as unknown as ExtensionContext);
  const collectingApi = (payloads: Array<Record<string, unknown>>) => ({
    events: {
      emit: (_channel: string, payload: unknown) => payloads.push(payload as Record<string, unknown>),
      on: () => () => undefined,
    },
  } as unknown as ExtensionAPI);

  const previousCtx = state.sharedCtx;
  const previousApi = state.extensionApi;
  const previousPrimary = state.primaryModel;
  const previousEnv = {
    interval: process.env.PI_LIMITS_WAIT_LIVELINESS_INTERVAL,
    control: process.env.PI_LIMITS_WAIT_CONTROL_FILE,
    json: process.env.PI_LIMITS_WAIT_STATUS_JSON,
    disabled: process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING,
  };
  const root = mkdtempSync(join(testTmpRoot, "limits-wait-control-"));
  process.env.PI_LIMITS_WAIT_LIVELINESS_INTERVAL = "1";
  delete process.env.PI_LIMITS_WAIT_CONTROL_FILE;
  delete process.env.PI_LIMITS_WAIT_STATUS_JSON;
  delete process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING;

  const sampleContext: LimitsWaitStatusContext = {
    waitId: "wait-sample",
    periodId: "period-1",
    reason: "rate-limit",
    error: "HTTP 429 retry-after-ms 724000",
    model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    plannedDurationMs: 1_800_000,
    plannedDeadline: 1_786_000_000_000,
    startedAt: 1_785_998_200_000,
    attempt: null,
    maxAttempts: null,
    livelinessIntervalMs: 15_000,
    controlFile: "/tmp/limits-wait.control",
  };

  try {
    {
      const entries: StatusEntry[] = [];
      const notes: Note[] = [];
      state.sharedCtx = makeCtx(entries, notes);
      publishStatusJson(statusPayload(sampleContext, "wait", "⏳ pi-limits-wait: still alive", 724_000));
      const payload = frames(entries)[0];
      ok(
        "structured status publishes v:1 JSON under its own key",
        entries.length === 1 && entries[0]!.key === LIVELINESS_JSON_STATUS_KEY
          && payload?.v === 1 && payload.ext === EXTENSION_VERSION && EXTENSION_VERSION === packageVersion && payload.event === "wait"
          && payload.waitId === "wait-sample" && payload.periodId === "period-1"
          && payload.reason === "rate-limit" && payload.remainingMs === 724_000
          && payload.model?.id === "claude-sonnet-4-5" && payload.controlFile === "/tmp/limits-wait.control",
        entries[0]?.text,
      );
      ok(
        "structured status is a single minified line and never touches the prose key",
        typeof entries[0]!.text === "string" && !entries[0]!.text.includes("\n")
          && proseEntries(entries).length === 0 && notes.length === 0,
      );
      clearStatusJson();
      ok("structured status clears to a blank statusText", entries.length === 2 && entries[1]!.text === undefined);
    }

    {
      const entries: StatusEntry[] = [];
      state.sharedCtx = makeCtx(entries, []);
      publishStatusJson(statusPayload(sampleContext, "wait", "message", 1));
      process.env.PI_LIMITS_WAIT_STATUS_JSON = "false";
      clearStatusJson();
      clearStatusJson();
      delete process.env.PI_LIMITS_WAIT_STATUS_JSON;
      ok(
        "an active structured status clears exactly once after its enable flag changes",
        entries.length === 2 && entries[0]!.text !== undefined && entries[1]!.text === undefined,
      );
    }

    {
      const entries: StatusEntry[] = [];
      let clearAttempts = 0;
      state.sharedCtx = {
        ...makeCtx(entries, []),
        ui: {
          ...makeCtx([], []).ui,
          setStatus: (key: string, text: string | undefined) => {
            if (text === undefined && clearAttempts++ === 0) throw new Error("temporarily unavailable");
            entries.push({ key, text });
          },
        },
      } as ExtensionContext;
      publishStatusJson(statusPayload(sampleContext, "wait", "message", 1));
      clearStatusJson();
      clearStatusJson();
      ok(
        "a failed structured-status clear retains ownership and retries",
        clearAttempts === 2 && entries.length === 2 && entries[1]!.text === undefined,
      );
    }

    {
      const entries: StatusEntry[] = [];
      state.sharedCtx = makeCtx(entries, []);
      process.env.PI_LIMITS_WAIT_STATUS_JSON = "false";
      publishStatusJson(statusPayload(sampleContext, "wait", "message", 1));
      clearStatusJson();
      delete process.env.PI_LIMITS_WAIT_STATUS_JSON;
      ok("PI_LIMITS_WAIT_STATUS_JSON=false restores 0.5.6 wire behaviour", entries.length === 0);
    }

    {
      const entries: StatusEntry[] = [];
      state.sharedCtx = makeCtx(entries, [], "interactive");
      publishStatusJson(statusPayload(sampleContext, "wait", "message", 1));
      ok("interactive hosts never receive the structured frame", entries.length === 0);
    }

    {
      const entries: StatusEntry[] = [];
      const notes: Note[] = [];
      const payloads: Array<Record<string, unknown>> = [];
      state.sharedCtx = makeCtx(entries, notes);
      state.extensionApi = collectingApi(payloads);
      const outcome = await waitForRetry("rate-limit", 2_400, undefined, {
        model: { provider: "anthropic", id: "claude-sonnet-4-5" },
        error: "HTTP 429 retry-after-ms 2400",
      });
      const waitFrames = frames(entries).filter((frame) => frame.event === "wait");
      const endFrames = frames(entries).filter((frame) => frame.event === "wait_end");
      ok(
        "a wait publishes one structured frame immediately and one per liveliness interval",
        outcome === "waited" && waitFrames.length >= 3
          && waitFrames.every((frame) => frame.waitId === waitFrames[0]!.waitId)
          && waitFrames.every((frame, index) => index === 0 || frame.remainingMs! < waitFrames[index - 1]!.remainingMs!),
        JSON.stringify(waitFrames.map((frame) => frame.remainingMs)),
      );
      ok(
        "structured wait frames carry the reason, model, schedule and null counters",
        waitFrames[0]?.reason === "rate-limit" && waitFrames[0].model?.provider === "anthropic"
          && waitFrames[0].plannedDurationMs === 2_400 && waitFrames[0].livelinessIntervalMs === 1_000
          && waitFrames[0].attempt === null && waitFrames[0].maxAttempts === null
          && waitFrames[0].controlFile === null && waitFrames[0].error === "HTTP 429 retry-after-ms 2400",
        JSON.stringify(waitFrames[0]),
      );
      ok(
        "a wait publishes exactly one wait_end and then clears both keys",
        endFrames.length === 1 && endFrames[0]!.outcome === "waited"
          && endFrames[0]!.remainingMs === 0
          && Number(endFrames[0]!.actualElapsedMs) >= 2_000
          && jsonEntries(entries).at(-1)?.text === undefined
          && proseEntries(entries).at(-1)?.text === undefined,
        JSON.stringify(endFrames),
      );
      ok(
        "the prose channel keeps its 0.5.6 text, level and cadence",
        notes.length === waitFrames.length && notes.every((note) => note.type === "info")
          && proseEntries(entries).filter((entry) => typeof entry.text === "string").length === waitFrames.length
          && notes.every((note, index) => note.message === waitFrames[index]!.message)
          && notes.every((note, index) => proseEntries(entries)[index]!.text === note.message)
          && /^⏳ pi-limits-wait: rate limited on anthropic\/claude-sonnet-4-5; still alive, waiting .* before the next retry\./.test(notes[0]!.message),
        JSON.stringify(notes),
      );
      ok(
        "the in-process bus payloads are unchanged by the structured channel",
        payloads.length === 2 && payloads[0]!.phase === "start" && payloads[1]!.phase === "end"
          && payloads[1]!.outcome === "waited" && !("event" in payloads[0]!) && !("attempt" in payloads[0]!),
        JSON.stringify(payloads),
      );
    }

    {
      const entries: StatusEntry[] = [];
      const notes: Note[] = [];
      state.sharedCtx = makeCtx(entries, notes);
      notifyFinalFailure("anthropic/claude-sonnet-4-5 failed and pi-limits-wait is not retrying: HTTP 400 boom", "HTTP 400 boom");
      const giveUp = frames(entries).filter((frame) => frame.event === "give_up");
      ok(
        "giving up publishes one terminal give_up frame and then clears both keys",
        giveUp.length === 1 && giveUp[0]!.waitId === null && giveUp[0]!.reason === null
          && giveUp[0]!.error === "HTTP 400 boom" && giveUp[0]!.remainingMs === null
          && giveUp[0]!.plannedDeadline === null && giveUp[0]!.message.includes("not retrying")
          && jsonEntries(entries).at(-1)?.text === undefined
          && proseEntries(entries).some((entry) => entry.text === undefined),
        JSON.stringify(frames(entries)),
      );
      ok(
        "giving up still notifies exactly one error with the unchanged prose text",
        notes.length === 1 && notes[0]!.type === "error" && notes[0]!.message.includes("HTTP 400 boom"),
        JSON.stringify(notes),
      );
    }

    {
      const controlFile = join(root, "claim-race.control");
      const consumedToken = JSON.stringify({ action: "skip", waitId: "wait-claim-race", issuedAt: Date.now() });
      const replacementToken = JSON.stringify({ action: "skip", waitId: "wait-newer", issuedAt: Date.now() + 1 });
      writeFileSync(controlFile, consumedToken);
      const claimedFile = await claimControlFile(controlFile, "wait-claim-race");
      if (claimedFile) {
        // Simulate the writer's atomic rename immediately after the extension's claim.
        writeFileSync(controlFile, replacementToken);
        rmSync(claimedFile, { force: true });
      }
      ok(
        "claimed-token cleanup cannot unlink an immediate canonical-path replacement",
        Boolean(claimedFile) && !existsSync(claimedFile!) && readFileSync(controlFile, "utf8") === replacementToken,
      );
      rmSync(controlFile, { force: true });

      let calls = 0;
      let releaseFirst!: () => void;
      const firstPoll = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const pollRunner = createSerializedAsyncRunner(async () => {
        calls++;
        if (calls === 1) await firstPoll;
      });
      const slowPoll = pollRunner.run();
      const overlappingTick = pollRunner.run();
      const coalesced = calls === 1 && slowPoll === overlappingTick && pollRunner.pending() === slowPoll;
      releaseFirst();
      await new Promise((resolve) => setTimeout(resolve, 0));
      pollRunner.run();
      await new Promise((resolve) => setTimeout(resolve, 0));
      ok("a slow control-file poll cannot overlap the next ticker poll", coalesced && calls === 2, `calls=${calls}`);
    }

    {
      const controlFile = join(root, "limits-wait.control");
      process.env.PI_LIMITS_WAIT_CONTROL_FILE = controlFile;
      const entries: StatusEntry[] = [];
      const payloads: Array<Record<string, unknown>> = [];
      state.sharedCtx = makeCtx(entries, []);
      state.extensionApi = collectingApi(payloads);
      const started = Date.now();
      const pending = waitForRetry("rate-limit", 30_000, undefined, { error: "HTTP 429" });
      const waitId = frames(entries)[0]?.waitId;
      writeFileSync(controlFile, JSON.stringify({ action: "skip", waitId, issuedAt: Date.now(), by: "ramcore" }));
      const outcome = await pending;
      const elapsed = Date.now() - started;
      const end = payloads.at(-1);
      ok(
        "a matching skip token settles the wait as skipped within about a second",
        outcome === "skipped" && elapsed < 4_000 && end?.phase === "end" && end.outcome === "skipped"
          && frames(entries).some((frame) => frame.event === "wait_end" && frame.outcome === "skipped"),
        `outcome=${outcome} elapsed=${elapsed}`,
      );
      ok("the consumed skip token is unlinked", !existsSync(controlFile));
      ok(
        "the control file path is advertised in the structured frame",
        frames(entries)[0]?.controlFile === controlFile,
      );
    }

    {
      const controlFile = join(root, "limits-wait.control");
      process.env.PI_LIMITS_WAIT_CONTROL_FILE = controlFile;
      const entries: StatusEntry[] = [];
      state.sharedCtx = makeCtx(entries, []);
      writeFileSync(controlFile, JSON.stringify({ action: "skip", waitId: "wait-from-an-earlier-wait", issuedAt: Date.now(), by: "ramcore" }));
      const outcome = await waitForRetry("rate-limit", 2_400);
      ok(
        "a token left over from an earlier wait is discarded without skipping a later wait",
        outcome === "waited" && !existsSync(controlFile),
        `outcome=${outcome}`,
      );

      writeFileSync(controlFile, JSON.stringify({ action: "skip", waitId: "*", issuedAt: Date.now() - 60_000, by: "ramcore" }));
      const staleWildcard = await waitForRetry("rate-limit", 2_400);
      ok(
        "a wildcard token issued before this wait started is discarded without skipping",
        staleWildcard === "waited" && !existsSync(controlFile),
        `outcome=${staleWildcard}`,
      );

      writeFileSync(controlFile, "not json at all");
      const malformed = await waitForRetry("rate-limit", 1_400);
      ok("a malformed control file is discarded without skipping", malformed === "waited" && !existsSync(controlFile));

      rmSync(controlFile, { force: true });
      const missing = await waitForRetry("rate-limit", 1_400);
      ok("a missing control file is ignored", missing === "waited");

      process.env.PI_LIMITS_WAIT_CONTROL_FILE = join(root, "no-such-directory", "limits-wait.control");
      const unreadable = await waitForRetry("rate-limit", 1_400);
      ok("an unreadable control path is ignored", unreadable === "waited");
    }

    {
      const now = Date.now();
      ok("skip tokens require the current waitId or the wildcard",
        isSkipToken({ action: "skip", waitId: "wait-1", issuedAt: now }, "wait-1", now - 10)
        && isSkipToken({ action: "skip", waitId: "*", issuedAt: now }, "wait-1", now - 10)
        && !isSkipToken({ action: "skip", waitId: "wait-2", issuedAt: now }, "wait-1", now - 10));
      ok("skip tokens require issuedAt at or after the wait start",
        !isSkipToken({ action: "skip", waitId: "*", issuedAt: now - 1 }, "wait-1", now)
        && isSkipToken({ action: "skip", waitId: "*", issuedAt: now }, "wait-1", now));
      ok("non-skip, malformed and non-object tokens are rejected",
        !isSkipToken({ action: "stop", waitId: "*", issuedAt: now }, "wait-1", 0)
        && !isSkipToken({ action: "skip", waitId: "*" }, "wait-1", 0)
        && !isSkipToken("skip", "wait-1", 0) && !isSkipToken(null, "wait-1", 0));
    }

    {
      const controlFile = join(root, "untouched.control");
      delete process.env.PI_LIMITS_WAIT_CONTROL_FILE;
      writeFileSync(controlFile, JSON.stringify({ action: "skip", waitId: "*", issuedAt: Date.now(), by: "ramcore" }));
      state.sharedCtx = makeCtx([], []);
      const outcome = await waitForRetry("rate-limit", 1_400);
      ok(
        "without PI_LIMITS_WAIT_CONTROL_FILE no token is read or consumed",
        outcome === "waited" && existsSync(controlFile),
        `outcome=${outcome}`,
      );

      process.env.PI_LIMITS_WAIT_CONTROL_FILE = controlFile;
      process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING = "true";
      const entries: StatusEntry[] = [];
      state.sharedCtx = makeCtx(entries, []);
      const disabled = await waitForRetry("rate-limit", 1_400);
      delete process.env.PI_LIMITS_WAIT_DISABLE_ALL_WAITING;
      ok(
        "the master kill switch emits no structured frame and polls no control file",
        disabled === "waited" && jsonEntries(entries).length === 0 && existsSync(controlFile),
        JSON.stringify(entries.map((entry) => entry.key)),
      );
      delete process.env.PI_LIMITS_WAIT_CONTROL_FILE;
    }

    {
      const entries: StatusEntry[] = [];
      const rpcModel = { provider: "rpc", id: "rpc-model", api: "openai-completions" } as Model<Api>;
      state.sharedCtx = makeCtx(entries, []);
      state.extensionApi = undefined;
      state.primaryModel = rpcModel;
      state.waitingEnabled = true;
      __setNonRetryableTuningForTests(2, 20);
      let attempts = 0;
      const delegate = ((model: Model<Api>) => {
        attempts++;
        return attempts === 1
          ? streamFrom([startEvent(model), errorEvent(model, "Internal server error")])
          : streamFrom([startEvent(model), doneEvent(model)]);
      }) as Parameters<typeof streamWithLimitsRetry>[1];
      await collect(streamWithLimitsRetry({} as ModelRuntime, delegate, rpcModel, context));
      const retryFrame = frames(entries).find((frame) => frame.event === "wait");
      ok(
        "the unknown-error path serialises its attempt counters",
        attempts === 2 && retryFrame?.reason === "retry" && retryFrame.attempt === 1 && retryFrame.maxAttempts === 2,
        JSON.stringify(retryFrame),
      );
      __setNonRetryableTuningForTests(1_000_000, 5_000);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    for (const [name, value] of [
      ["PI_LIMITS_WAIT_LIVELINESS_INTERVAL", previousEnv.interval],
      ["PI_LIMITS_WAIT_CONTROL_FILE", previousEnv.control],
      ["PI_LIMITS_WAIT_STATUS_JSON", previousEnv.json],
      ["PI_LIMITS_WAIT_DISABLE_ALL_WAITING", previousEnv.disabled],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    state.sharedCtx = previousCtx;
    state.extensionApi = previousApi;
    state.primaryModel = previousPrimary;
  }
}

section("header dispatch tolerates stale extension contexts");
{
  const staleError = () => {
    throw new Error("This extension ctx is stale after session replacement or reload.");
  };
  const prototype = ExtensionRunner.prototype as unknown as { createContext: (...args: unknown[]) => unknown };
  const SLOT = Symbol.for("oira666.pi-limits-wait.header-dispatch.v1");
  const slotHolder = prototype as unknown as Record<symbol, unknown>;
  const originalCreate = prototype.createContext;
  const originalSlot = Object.getOwnPropertyDescriptor(prototype, SLOT);
  const previousCtx = state.sharedCtx;
  try {
    // Base createContext returns a context whose modelRegistry getter throws, like a stale runner.
    prototype.createContext = function () {
      return Object.defineProperty({}, "modelRegistry", { get: staleError });
    };
    delete slotHolder[SLOT];
    installHeaderDispatch();
    let threw: unknown;
    let context: unknown;
    try {
      context = prototype.createContext.call({});
    } catch (error) {
      threw = error;
    }
    ok("createContext wrapper does not throw for a stale runner", threw === undefined, String(threw));
    ok("createContext wrapper still returns the context", context !== undefined);

    state.sharedCtx = Object.defineProperty({}, "modelRegistry", { get: staleError }) as ExtensionContext;
    let transformThrew: unknown;
    let transform: unknown = "unset";
    try {
      transform = fallbackHeaderTransform();
    } catch (error) {
      transformThrew = error;
    }
    ok(
      "fallbackHeaderTransform returns undefined for a stale shared ctx",
      transformThrew === undefined && transform === undefined,
      String(transformThrew ?? transform),
    );
  } finally {
    prototype.createContext = originalCreate;
    if (originalSlot) Object.defineProperty(prototype, SLOT, originalSlot);
    else delete slotHolder[SLOT];
    state.sharedCtx = previousCtx;
  }
}

rmSync(isolatedSettingsRoot, { recursive: true, force: true });
console.log(`\n${"═".repeat(64)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
