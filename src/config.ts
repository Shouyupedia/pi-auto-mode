import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isFileTool, isShellTool } from "./rules.ts";

export const MODES = ["auto", "ask", "off"] as const;
export type Mode = (typeof MODES)[number];

export interface ConfigRule {
  tool: string;
  pattern: string;
}

export interface AutoModeConfig {
  defaultMode: Mode;
  classifierModel?: string;
  classifierTimeoutMs: number;
  allow: ConfigRule[];
  deny: ConfigRule[];
  maxConsecutiveDenials: number;
  maxTotalDenials: number;
}

export const DEFAULT_CONFIG: AutoModeConfig = {
  defaultMode: "auto",
  classifierTimeoutMs: 30_000,
  allow: [],
  deny: [],
  maxConsecutiveDenials: 3,
  maxTotalDenials: 20,
};

const CONFIG_FILENAME = "auto-mode.json";
const MAX_TIMER_MS = 2_147_483_647; // Node clamps larger setTimeout values to 1 ms.

export function isMode(value: unknown): value is Mode {
  return value === "auto" || value === "ask" || value === "off";
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function parseRules(value: unknown, name: string): ConfigRule[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array of rules`);
  return value.map((entry, index) => {
    const { tool, pattern } = asRecord(entry);
    if (typeof tool !== "string" || !tool.trim() || typeof pattern !== "string") {
      throw new Error(`${name}[${index}] must contain a tool name and a regex pattern`);
    }
    try {
      new RegExp(pattern);
    } catch {
      throw new Error(`${name}[${index}].pattern is not a valid JavaScript regex`);
    }
    return { tool, pattern };
  });
}

function parsePositiveInteger(value: unknown, name: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  }
  return value;
}

function parseUserConfig(value: unknown): Partial<AutoModeConfig> {
  const raw = asRecord(value);
  const config: Partial<AutoModeConfig> = {};
  for (const key of Object.keys(raw)) {
    const field = raw[key];
    switch (key) {
      case "defaultMode":
        if (!isMode(field)) throw new Error("defaultMode must be auto, ask, or off");
        config.defaultMode = field;
        break;
      case "classifierModel":
        // The first slash separates the provider from the model ID, which may itself contain slashes.
        if (typeof field !== "string" || !/^[^/\s]+\/[^/\s][^\s]*$/.test(field)) {
          throw new Error("classifierModel must have the form provider/id");
        }
        config.classifierModel = field;
        break;
      case "classifierTimeoutMs":
        config[key] = parsePositiveInteger(field, key, MAX_TIMER_MS);
        break;
      case "maxConsecutiveDenials":
      case "maxTotalDenials":
        config[key] = parsePositiveInteger(field, key);
        break;
      case "allow":
      case "deny":
        config[key] = parseRules(field, key);
        break;
      default:
        throw new Error(`Unknown config field: ${key}`);
    }
  }
  return config;
}

export function mergeConfig(user?: Partial<AutoModeConfig>, project?: Partial<AutoModeConfig>): AutoModeConfig {
  return {
    ...DEFAULT_CONFIG,
    ...user,
    allow: [...(user?.allow ?? DEFAULT_CONFIG.allow)],
    deny: [...(user?.deny ?? DEFAULT_CONFIG.deny), ...(project?.deny ?? [])],
  };
}

export interface LoadedConfig {
  config: AutoModeConfig;
  userPath: string;
  projectPath?: string;
  errors: string[];
}

function readConfig<T>(path: string, parse: (value: unknown) => T, errors: string[]): T | undefined {
  let data: string;
  try {
    data = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  }
  try {
    return parse(JSON.parse(data));
  } catch (error) {
    errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function loadConfig(agentDir: string, cwd: string, projectTrusted: boolean): LoadedConfig {
  const errors: string[] = [];
  const userPath = join(agentDir, CONFIG_FILENAME);
  const projectPath = projectTrusted ? join(cwd, ".pi", CONFIG_FILENAME) : undefined;
  const user = readConfig(userPath, parseUserConfig, errors);
  const project = projectPath ? readConfig(projectPath, (value) => {
    const { deny } = asRecord(value);
    return { deny: deny === undefined ? [] : parseRules(deny, "deny") };
  }, errors) : undefined;
  return { config: mergeConfig(user, project), userPath, projectPath, errors };
}

export function matchesConfigRule(rule: ConfigRule, toolName: string, input: Record<string, unknown>): boolean {
  if (rule.tool !== toolName) return false;
  const value = isShellTool(toolName) ? input.command : isFileTool(toolName) ? input.path ?? "." : JSON.stringify(input);
  return typeof value === "string" && new RegExp(rule.pattern).test(value);
}
