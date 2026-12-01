import { classifyShellCommand, type RuleDecision } from "./bash.ts";
import { isHardBlockedWritePath, isHomeOrRootPath, isInsideCwd, isProtectedPath, isSecretPath, resolveToolPath } from "./paths.ts";

export const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);

export function isShellTool(toolName: string): toolName is "bash" | "powershell" {
  return toolName === "bash" || toolName === "powershell";
}

export function isFileTool(toolName: string): boolean {
  return READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName);
}

export function classifyByRules(toolName: string, input: Record<string, unknown>, cwd: string, homeDir: string): RuleDecision {
  if (isShellTool(toolName)) {
    if (typeof input.command !== "string") return { decision: "review", reason: "Shell command is missing" };
    return classifyShellCommand(input.command, cwd, homeDir, toolName);
  }
  if (!isFileTool(toolName)) return { decision: "review", reason: "Custom tool requires review" };

  const rawPath = input.path ?? (toolName === "ls" || toolName === "find" || toolName === "grep" ? "." : undefined);
  if (typeof rawPath !== "string") return { decision: "review", reason: "File tool path is missing or invalid" };

  let path: string;
  try {
    path = resolveToolPath(rawPath, cwd, homeDir);
  } catch (error) {
    // Pi also interprets file:// inputs, which can fail to parse.
    return { decision: "review", reason: `Could not resolve the tool path: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (READ_TOOLS.has(toolName)) {
    if (isHomeOrRootPath(path, homeDir)) return { decision: "review", reason: "Read targets the home directory or filesystem root" };
    return isSecretPath(path)
      ? { decision: "review", reason: "Read targets a secret or credential path" }
      : { decision: "allow", reason: "Read-only file tool on a non-secret path" };
  }
  if (isHardBlockedWritePath(path)) {
    return { decision: "block", reason: "Writing to shell startup, system, or credential files is blocked" };
  }
  if (isProtectedPath(path)) return { decision: "review", reason: "Write targets a protected path" };
  if (!isInsideCwd(path, cwd)) return { decision: "review", reason: "Write targets a path outside the project" };
  return { decision: "allow", reason: "Write targets an ordinary path inside the project" };
}
