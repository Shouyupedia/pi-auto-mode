import { homedir } from "node:os";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { classifyWithModel, recentUserMessages, type ClassifierDecision } from "./classifier.ts";
import { DEFAULT_CONFIG, isMode, loadConfig, matchesConfigRule, MODES, type LoadedConfig, type Mode } from "./config.ts";
import { classifyByRules, READ_TOOLS } from "./rules.ts";

const NAME = "auto-mode";
const STATE_ENTRY = "auto-mode-state";
const DECISION_ENTRY = "auto-mode-decision";
const PROMPT_INPUT_LIMIT = 2_000;

type Denial = { source: "config" | "rules" | "classifier" | "ask"; reason: string };

function restoredMode(ctx: ExtensionContext): Mode | undefined {
  for (const entry of ctx.sessionManager.getBranch().reverse()) {
    if (entry.type !== "custom" || entry.customType !== STATE_ENTRY) continue;
    const data: unknown = entry.data;
    if (typeof data === "object" && data !== null && "mode" in data && isMode(data.mode)) return data.mode;
  }
  return undefined;
}

function summarizeCall(event: ToolCallEvent): string {
  const input = JSON.stringify(event.input);
  return `${event.toolName}: ${input.length > PROMPT_INPUT_LIMIT ? `${input.slice(0, PROMPT_INPUT_LIMIT)} [truncated]` : input}`;
}

export default function autoMode(pi: ExtensionAPI): void {
  const agentDir = getAgentDir();
  const homeDir = homedir();
  const cache = new Map<string, ClassifierDecision>();
  let mode: Mode = DEFAULT_CONFIG.defaultMode;
  let loaded: LoadedConfig | undefined;
  let consecutiveDenials = 0;
  let totalDenials = 0;
  let decisionQueue = Promise.resolve();

  const updateStatus = (ctx: ExtensionContext) => ctx.ui.setStatus(NAME, `Auto mode: ${mode}`);

  function setMode(next: Mode, ctx: ExtensionContext) {
    mode = next;
    consecutiveDenials = 0;
    totalDenials = 0;
    pi.appendEntry(STATE_ENTRY, { mode });
    updateStatus(ctx);
  }

  pi.registerFlag(NAME, { type: "string", description: "Start tool permission mode: auto, ask, or off" });

  pi.on("session_start", (event, ctx) => {
    loaded = loadConfig(agentDir, ctx.cwd, ctx.isProjectTrusted());
    if (loaded.errors.length) ctx.ui.notify(`Auto mode config error; using defaults for invalid files:\n${loaded.errors.join("\n")}`, "error");
    cache.clear();
    consecutiveDenials = 0;
    totalDenials = 0;
    mode = restoredMode(ctx) ?? loaded.config.defaultMode;
    if (event.reason === "startup") {
      const flag = pi.getFlag(NAME);
      if (isMode(flag)) {
        setMode(flag, ctx);
        return;
      }
      if (flag !== undefined) ctx.ui.notify("--auto-mode must be auto, ask, or off", "error");
    }
    updateStatus(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    mode = restoredMode(ctx) ?? loaded?.config.defaultMode ?? DEFAULT_CONFIG.defaultMode;
    updateStatus(ctx);
  });

  pi.registerShortcut("alt+a", {
    description: "Cycle tool permission mode: auto, ask, off",
    handler(ctx) {
      setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length], ctx);
    },
  });

  pi.registerCommand(NAME, {
    description: "Set tool permission mode or show its status",
    getArgumentCompletions(prefix) {
      const matches = [...MODES, "status"].filter((value) => value.startsWith(prefix));
      return matches.length ? matches.map((value) => ({ value, label: value })) : null;
    },
    async handler(args, ctx) {
      const arg = args.trim();
      if (isMode(arg)) {
        setMode(arg, ctx);
      } else if (!arg || arg === "status") {
        const currentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id} (current Pi model)` : "not available";
        const model = loaded?.config.classifierModel ?? currentModel;
        ctx.ui.notify([
          `Auto mode: ${mode}`,
          `Blocked calls: ${consecutiveDenials} consecutive, ${totalDenials} total`,
          `Classifier: ${model}`,
          `Config: ${loaded?.userPath}`,
          `Project config: ${loaded?.projectPath ?? "not loaded (untrusted project)"}`,
        ].join("\n"), "info");
      } else {
        ctx.ui.notify("Usage: /auto-mode [auto|ask|off|status]", "warning");
      }
    },
  });

  async function autoDenial(event: ToolCallEvent, ctx: ExtensionContext): Promise<Denial | undefined> {
    const { toolName, input } = event;
    const config = loaded?.config ?? DEFAULT_CONFIG;
    const deny = config.deny.find((rule) => matchesConfigRule(rule, toolName, input));
    if (deny) return { source: "config", reason: `Matches a configured deny rule (${deny.pattern})` };

    // Built-in hard blocks outrank allow rules so a pattern cannot whitelist
    // a command that also performs a blocked action.
    const result = classifyByRules(toolName, input, ctx.cwd, homeDir);
    if (result.decision === "block") return { source: "rules", reason: result.reason };
    if (config.allow.some((rule) => matchesConfigRule(rule, toolName, input))) return undefined;
    if (result.decision === "allow") return undefined;

    const classified = await classifyWithModel({
      registry: ctx.modelRegistry,
      currentModel: ctx.model,
      classifierModel: config.classifierModel,
      timeoutMs: config.classifierTimeoutMs,
      signal: ctx.signal,
      cwd: ctx.cwd,
      userMessages: recentUserMessages(ctx.sessionManager.getBranch()),
      toolName,
      input,
      cache,
    });
    return classified.decision === "block" ? { source: "classifier", reason: classified.reason } : undefined;
  }

  function block(event: ToolCallEvent, ctx: ExtensionContext, { source, reason }: Denial) {
    // Ask-mode decisions use their own prompt; they must not consume the
    // auto-mode denial budget.
    if (source !== "ask") {
      consecutiveDenials++;
      totalDenials++;
    }
    pi.appendEntry(DECISION_ENTRY, { toolName: event.toolName, decision: "block", source, reason });
    ctx.ui.notify(`Blocked ${event.toolName}: ${reason}`, "warning");
    const prefix = `Auto mode blocked this ${event.toolName} call: ${reason.replace(/[.]+$/, "")}.`;
    return {
      block: true,
      reason: `${prefix} Do not retry the same action or try to work around this block; choose a safer approach or ask the user to perform/approve it.`,
    };
  }

  pi.on("tool_call", async (event, ctx) => {
    const callMode = mode;
    if (callMode === "off") return;

    // Pi may dispatch calls concurrently. Decide them in order so they can
    // reuse classifier results and observe the preceding denial count.
    const decision = decisionQueue.then(async () => {
      const denial = callMode === "auto" ? await autoDenial(event, ctx) : undefined;
      if (callMode === "ask" && !READ_TOOLS.has(event.toolName)) {
        if (!ctx.hasUI) return block(event, ctx, { source: "ask", reason: "This tool requires user approval, but no UI is available" });
        const approved = await ctx.ui.confirm("Allow this tool call?", summarizeCall(event), { signal: ctx.signal });
        if (!approved) return block(event, ctx, { source: "ask", reason: "User approval was not granted" });
      }
      if (denial) {
        const config = loaded?.config ?? DEFAULT_CONFIG;
        const atLimit = consecutiveDenials >= config.maxConsecutiveDenials || totalDenials >= config.maxTotalDenials;
        if (!atLimit || !ctx.hasUI || ctx.signal?.aborted) return block(event, ctx, denial);
        const approved = await ctx.ui.confirm(
          "Auto mode denial limit reached. Allow this call?",
          `${summarizeCall(event)}\n\nBlock reason: ${denial.reason}`,
          { signal: ctx.signal },
        );
        if (!approved) return block(event, ctx, denial);
      }
      consecutiveDenials = 0;
      return undefined;
    });
    // The hook still receives a rejection if the UI or Pi fails. Later calls
    // need not inherit that rejection when they take their turn.
    decisionQueue = decision.then(() => undefined, () => undefined);
    return decision;
  });
}
