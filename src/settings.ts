import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { FALLBACK_MODELS_KEY, PREFER_SAME_MODEL_KEY, PROBE_INTERVAL_KEY, SETTINGS_FILE_NAME } from "./constants.js";
import { formatModel, modelKey } from "./models.js";
import { state } from "./state.js";
import type { ConfiguredModel } from "./types.js";
import { configuredProbeIntervalMs } from "./ui.js";
import { pruneWeeklyBudgetMemory, readReleaseReserveBeforeReset, readWeeklyLimitReserve } from "./weekly-limit.js";

export function parseProbeIntervalSeconds(raw: unknown): number | undefined {
  const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : undefined;
  const value = record?.[PROBE_INTERVAL_KEY] ?? record?.probeIntervalSeconds;
  const seconds = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0) return seconds;
  return undefined;
}

export function parsePreferSameModel(raw: Record<string, unknown>, warnings: string[] = []): boolean {
  const value = raw[PREFER_SAME_MODEL_KEY];
  if (value === undefined || typeof value === "boolean") return value === true;
  warnings.push(`${PREFER_SAME_MODEL_KEY} must be true or false`);
  return false;
}

function isThinkingLevel(value: unknown): value is ModelThinkingLevel {
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(value));
}

export function parseConfiguredModels(raw: unknown, warnings: string[] = []): ConfiguredModel[] {
  const source = raw && typeof raw === "object" && Array.isArray((raw as { [FALLBACK_MODELS_KEY]?: unknown })[FALLBACK_MODELS_KEY])
    ? (raw as { [FALLBACK_MODELS_KEY]: unknown[] })[FALLBACK_MODELS_KEY]
    : [];

  const models: ConfiguredModel[] = [];
  for (const item of source) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const provider = typeof record.provider === "string" ? record.provider.trim() : "";
    const modelname =
      typeof record.modelname === "string" ? record.modelname.trim()
      : typeof record.modelName === "string" ? record.modelName.trim()
      : typeof record.model === "string" ? record.model.trim()
      : "";
    const reasoning = record["reasoning effort"] ?? record.reasoningEffort ?? record.reasoning_effort;
    if (!provider || !modelname) continue;
    const label = `${provider}/${modelname}`;
    const weeklyLimitReserve = readWeeklyLimitReserve(record, label, warnings);
    const releaseReserveBeforeResetMs = readReleaseReserveBeforeReset(record, label, weeklyLimitReserve !== undefined, warnings);
    models.push({
      provider,
      modelname,
      reasoningEffort: isThinkingLevel(reasoning) ? reasoning : undefined,
      ...(weeklyLimitReserve === undefined ? {} : { weeklyLimitReserve }),
      ...(releaseReserveBeforeResetMs === undefined ? {} : { releaseReserveBeforeResetMs }),
    });
  }
  return models;
}

export function configFileCandidates(
  cwd: string,
  agentDir = getAgentDir(),
  homeDir = homedir(),
  isProjectTrusted = false,
): string[] {
  const alwaysLoaded = [
    join(homeDir, ".config", ".pi", SETTINGS_FILE_NAME),
    join(agentDir, SETTINGS_FILE_NAME),
  ];
  if (!isProjectTrusted) return alwaysLoaded;

  let directory = resolve(cwd);
  while (true) {
    const projectFiles = [
      join(directory, `.${SETTINGS_FILE_NAME}`),
      join(directory, ".pi", SETTINGS_FILE_NAME),
    ];
    // Use one project scope, not a merge of every ancestor's settings.
    if (projectFiles.some((path) => existsSync(path))) return [...alwaysLoaded, ...projectFiles];
    const parent = dirname(directory);
    if (parent === directory) return alwaysLoaded;
    directory = parent;
  }
}

function mergeConfig(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  return { ...base, ...override };
}

export function readFallbackSettings(
  cwd: string,
  agentDir = getAgentDir(),
  homeDir = homedir(),
  isProjectTrusted = false,
): { config: Record<string, unknown>; loadedPaths: string[]; warnings: string[] } {
  let config: Record<string, unknown> = {};
  const loadedPaths: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  for (const candidate of configFileCandidates(cwd, agentDir, homeDir, isProjectTrusted)) {
    const path = resolve(candidate);
    if (seen.has(path)) continue;
    seen.add(path);
    if (!existsSync(path)) continue;

    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        warnings.push(`${path}: expected a JSON object`);
        continue;
      }
      config = mergeConfig(config, parsed as Record<string, unknown>);
      loadedPaths.push(path);
    } catch (err) {
      warnings.push(`${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { config, loadedPaths, warnings };
}

export function __readFallbackSettingsForTests(
  cwd: string,
  agentDir: string,
  homeDir: string,
  isProjectTrusted: boolean,
): { config: Record<string, unknown>; loadedPaths: string[]; warnings: string[] } {
  return readFallbackSettings(cwd, agentDir, homeDir, isProjectTrusted);
}

export function loadFallbackSettings(ctx: ExtensionContext): void {
  state.fallbackModels = [];
  state.preferSameModel = false;

  try {
    const { config, loadedPaths, warnings } = readFallbackSettings(
      ctx.cwd,
      getAgentDir(),
      homedir(),
      typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted(),
    );
    const content = JSON.stringify({ config, loadedPaths, warnings });
    const shouldNotify = state.settingsSignature !== content;
    state.settingsSignature = content;

    state.probeIntervalMs = configuredProbeIntervalMs(parseProbeIntervalSeconds(config));
    state.preferSameModel = parsePreferSameModel(config, warnings);

    const configured = parseConfiguredModels(config, warnings);
    if (configured.length === 0) {
      pruneWeeklyBudgetMemory();
      if (shouldNotify && warnings.length > 0) ctx.ui.notify(`Could not fully load ${SETTINGS_FILE_NAME}: ${warnings.join(", ")}`, "warning");
      return;
    }

    const modelWarnings: string[] = [];
    const seen = new Set<string>();

    for (const entry of configured) {
      const model = ctx.modelRegistry.find(entry.provider, entry.modelname);
      if (!model) {
        modelWarnings.push(`missing ${entry.provider}/${entry.modelname}`);
        continue;
      }
      if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
        modelWarnings.push(`no auth ${entry.provider}/${entry.modelname}`);
        continue;
      }
      const key = modelKey(model);
      if (seen.has(key)) continue;
      seen.add(key);
      state.fallbackModels.push({
        model,
        reasoningEffort: entry.reasoningEffort,
        weeklyLimitReserve: entry.weeklyLimitReserve,
        releaseReserveBeforeResetMs: entry.releaseReserveBeforeResetMs,
      });
    }
    pruneWeeklyBudgetMemory();

    const lines = state.fallbackModels.map((entry, index) =>
      `${index + 1}. ${formatModel(entry.model)}${entry.reasoningEffort ? ` (${entry.reasoningEffort})` : ""}`
        + (entry.weeklyLimitReserve === undefined ? "" : `, weekly limit reserve ${entry.weeklyLimitReserve}%`)
        + (entry.releaseReserveBeforeResetMs === undefined ? "" : ` released ${entry.releaseReserveBeforeResetMs / 3_600_000}h before reset`),
    );
    if (state.preferSameModel && lines.length > 0) lines.push(`${PREFER_SAME_MODEL_KEY}: the startup model is tried first on each fallback provider that has it.`);
    const source = loadedPaths.length > 0 ? ` from ${loadedPaths.join(", ")}` : "";
    const message = lines.length > 0
      ? `Loaded ${SETTINGS_FILE_NAME}.${FALLBACK_MODELS_KEY}${source}:\n${lines.join("\n")}`
      : `Loaded ${SETTINGS_FILE_NAME}.${FALLBACK_MODELS_KEY}${source}, but no usable fallback models were found.`;
    const allWarnings = [...warnings, ...modelWarnings];
    if (shouldNotify) {
      ctx.ui.notify(allWarnings.length > 0 ? `${message}\nSkipped: ${allWarnings.join(", ")}` : message, allWarnings.length > 0 ? "warning" : "info");
    }
  } catch (err) {
    ctx.ui.notify(`Could not load ${SETTINGS_FILE_NAME}.${FALLBACK_MODELS_KEY}: ${err instanceof Error ? err.message : String(err)}`, "warning");
  }
}
