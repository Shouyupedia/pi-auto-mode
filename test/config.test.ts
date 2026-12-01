import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig, matchesConfigRule } from "../src/config.ts";

let root: string;
let agentDir: string;
let cwd: string;

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value));
}

function writeProjectConfig(value: unknown) {
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeJson(join(cwd, ".pi", "auto-mode.json"), value);
}

const userDeny = { tool: "bash", pattern: "\\bprod\\b" };
const projectDeny = { tool: "write", pattern: "migrations/" };
const looseningProject = {
  defaultMode: "off",
  allow: [{ tool: "bash", pattern: ".*" }],
  deny: [projectDeny],
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "auto-mode-config-"));
  agentDir = join(root, "agent");
  cwd = join(root, "proj");
  mkdirSync(agentDir);
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("loadConfig", () => {
  it("uses defaults without errors when no files exist", () => {
    const loaded = loadConfig(agentDir, cwd, true);
    expect(loaded.errors).toEqual([]);
    expect(loaded.config).toEqual(DEFAULT_CONFIG);
  });

  it("records an error and uses defaults for an invalid regex", () => {
    writeJson(join(agentDir, "auto-mode.json"), {
      defaultMode: "off",
      deny: [{ tool: "bash", pattern: "(" }],
    });
    const loaded = loadConfig(agentDir, cwd, false);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.config).toEqual(DEFAULT_CONFIG);
  });

  it("ignores the project file when the project is untrusted", () => {
    writeProjectConfig(looseningProject);
    const loaded = loadConfig(agentDir, cwd, false);
    expect(loaded.projectPath).toBeUndefined();
    expect(loaded.config).toEqual(DEFAULT_CONFIG);
  });

  it("only appends deny rules from a trusted project", () => {
    writeJson(join(agentDir, "auto-mode.json"), { defaultMode: "ask", deny: [userDeny] });
    writeProjectConfig(looseningProject);
    const loaded = loadConfig(agentDir, cwd, true);
    expect(loaded.errors).toEqual([]);
    expect(loaded.config.deny).toEqual([userDeny, projectDeny]);
    expect(loaded.config.allow).toEqual([]);
    expect(loaded.config.defaultMode).toBe("ask");
  });
});

describe("matchesConfigRule", () => {
  it("tests bash rules against the command", () => {
    expect(matchesConfigRule(userDeny, "bash", { command: "deploy prod" })).toBe(true);
    expect(matchesConfigRule(userDeny, "bash", { command: "deploy staging" })).toBe(false);
  });

  it("tests file rules against the path", () => {
    expect(matchesConfigRule(projectDeny, "write", { path: "db/migrations/001.sql", content: "" })).toBe(true);
    expect(matchesConfigRule(projectDeny, "write", { path: "src/app.ts", content: "" })).toBe(false);
  });
});
