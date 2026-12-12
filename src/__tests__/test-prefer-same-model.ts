import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { __configureFallbackModelsForTests, __setProbeIntervalForTests, candidateOrder, streamWithLimitsRetry } from "../index.js";
import { loadFallbackSettings } from "../settings.js";
import { state } from "../state.js";

let passed = 0;
let failed = 0;
function ok(label: string, condition: boolean, detail?: string): void {
  if (condition) passed++;
  else failed++;
  console.log(`${condition ? "✅" : "❌"} ${label}${!condition && detail ? `\n   ${detail}` : ""}`);
}

function message(model: Model<Api>, stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, ...(errorMessage ? { errorMessage } : {}), timestamp: Date.now(),
  };
}

function streamFrom(events: AssistantMessageEvent[]) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    for (const event of events) stream.push(event);
    stream.end();
  });
  return stream;
}

const model = (provider: string, id: string) => ({ provider, id, api: "openai-completions", reasoning: true } as Model<Api>);
const key = (entry: Pick<Model<Api>, "provider" | "id">) => `${entry.provider}/${entry.id}`;

// Startup model a/sonnet. Provider b and d also serve sonnet; provider c does not.
const registryModels = [
  model("a", "sonnet"), model("b", "sonnet"), model("b", "opus"), model("c", "gpt"), model("d", "sonnet"), model("d", "opus"),
];
const primary = registryModels[0]!;
const find = (provider: string, id: string) => registryModels.find((entry) => entry.provider === provider && entry.id === id);

const root = mkdtempSync(join(tmpdir(), "limits-wait-same-model-"));
mkdirSync(join(root, ".pi"), { recursive: true });
// Never read the developer's global or agent settings.
process.env.HOME = join(root, "home");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const settingsPath = join(root, ".pi", "limits-wait.json");
const writeSettings = (prefer: unknown) => writeFileSync(settingsPath, JSON.stringify({
  ...(prefer === undefined ? {} : { "prefer-the-same-model": prefer }),
  "fallback-models": [
    { provider: "b", modelname: "opus", "reasoning effort": "high" },
    { provider: "c", modelname: "gpt", "reasoning effort": "high" },
    { provider: "d", modelname: "opus", "reasoning effort": "high" },
  ],
}));

const notes: string[] = [];
const ctx = {
  cwd: root,
  model: primary,
  isProjectTrusted: () => true,
  modelRegistry: { find, hasConfiguredAuth: () => true },
  ui: {
    notify: (text: string) => { notes.push(text); },
    setWorkingMessage: () => undefined,
    setStatus: () => undefined,
    getEditorText: () => "",
    onTerminalInput: () => () => undefined,
  },
} as unknown as ExtensionContext;
const setCurrent = (next: Model<Api>) => { (ctx as unknown as { model: Model<Api> }).model = next; };
const thinking: ModelThinkingLevel[] = [];
state.extensionApi = {
  setModel: async (next: Model<Api>) => { setCurrent(next); return true; },
  setThinkingLevel: (level: ModelThinkingLevel) => { thinking.push(level); },
} as unknown as typeof state.extensionApi;

const limited = new Set<string>();
let calls: string[] = [];
const delegate = ((requested: Model<Api>, _context: Context, options?: ModelsSimpleStreamOptions) => {
  calls.push(`${key(requested)}:${options?.reasoning ?? "none"}`);
  return limited.has(key(requested))
    ? streamFrom([{ type: "error", reason: "error", error: message(requested, "error", "HTTP 429 rate_limit_error") }])
    : streamFrom([{ type: "done", reason: "stop", message: message(requested, "stop") }]);
}) as Parameters<typeof streamWithLimitsRetry>[1];
const requestContext: Context = { systemPrompt: "", messages: [] };
const request = async (prefer: unknown) => {
  writeSettings(prefer);
  calls = [];
  const stream = streamWithLimitsRetry({} as ModelRuntime, delegate, ctx.model!, requestContext);
  for await (const _event of stream) { /* drain */ }
  return calls.join(",");
};
const reset = () => {
  __configureFallbackModelsForTests([], ctx);
  __setProbeIntervalForTests(0);
  state.primaryModel = primary;
  state.primaryThinkingLevel = "medium";
  setCurrent(primary);
  limited.clear();
  thinking.length = 0;
};

try {
  reset();
  limited.add("a/sonnet");
  ok("without the setting, fallback uses the configured model", await request(undefined) === "a/sonnet:medium,b/opus:high");

  reset();
  limited.add("a/sonnet");
  ok("the startup model and reasoning are kept on a provider that has it",
    await request(true) === "a/sonnet:medium,b/sonnet:medium" && key(ctx.model!) === "b/sonnet" && thinking.at(-1) === "medium");
  ok("the order lists each same-model alternative before its provider's fallback",
    candidateOrder(primary).map((entry) => key(entry.model)).join(",") === "a/sonnet,b/sonnet,b/opus,c/gpt,d/sonnet,d/opus");
  ok("the load notice mentions the setting", notes.some((text) => text.includes("prefer-the-same-model")));

  limited.add("b/sonnet");
  ok("a limited same model falls back to the configured model on that provider",
    await request(true) === "b/sonnet:medium,b/opus:high" && thinking.at(-1) === "high");

  limited.add("b/opus");
  ok("a provider without the startup model uses the configured model",
    await request(true) === "b/opus:high,c/gpt:high" && key(ctx.model!) === "c/gpt");

  limited.add("c/gpt");
  ok("jumping to another provider with the startup model restores model and reasoning",
    await request(true) === "c/gpt:high,d/sonnet:medium" && key(ctx.model!) === "d/sonnet" && thinking.at(-1) === "medium");

  const alternate = registryModels[1]!;
  alternate.thinkingLevelMap = { off: null, minimal: null };
  for (const requested of ["off", "minimal"] as const) {
    reset();
    state.primaryThinkingLevel = requested;
    limited.add("a/sonnet");
    ok(`a same-model fallback that rejects ${requested} uses its supported level on the wire and in Pi`,
      await request(true) === `a/sonnet:${requested === "off" ? "none" : requested},b/sonnet:low` && thinking.at(-1) === "low");
  }
  alternate.thinkingLevelMap = { minimal: null, high: null, xhigh: "xhigh" };
  reset();
  state.primaryThinkingLevel = "high";
  limited.add("a/sonnet");
  ok("the fallback uses template-reported levels", await request(true) === "a/sonnet:high,b/sonnet:xhigh" && thinking.at(-1) === "xhigh");
  reset();
  state.primaryThinkingLevel = "off";
  limited.add("a/sonnet");
  ok("the fallback leaves supported off disabled", await request(true) === "a/sonnet:none,b/sonnet:none" && thinking.at(-1) === "off");
  delete alternate.thinkingLevelMap;

  reset();
  notes.length = 0;
  limited.add("a/sonnet");
  ok("a non-boolean value is ignored with a warning",
    await request("yes") === "a/sonnet:medium,b/opus:high" && notes.some((text) => text.includes("must be true or false")));

  reset();
  writeSettings(true);
  state.sharedCtx = { ...ctx, modelRegistry: { find, hasConfiguredAuth: (entry: Model<Api>) => key(entry) !== "b/sonnet" } } as unknown as ExtensionContext;
  loadFallbackSettings(state.sharedCtx);
  ok("a same model without auth is skipped", !candidateOrder(primary).map((entry) => key(entry.model)).includes("b/sonnet"));
} finally {
  __configureFallbackModelsForTests([]);
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
