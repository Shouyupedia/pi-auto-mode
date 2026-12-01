import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  classifyWithModel,
  parseClassifierResponse,
  recentUserMessages,
  type ClassifierDecision,
  type ClassifierRegistry,
  type ClassifierRequest,
} from "../src/classifier.ts";

const MODEL = { provider: "test", id: "fake" } as unknown as Model<Api>;
const SHORT_TIMEOUT_MS = 20;

type CompleteResult = Awaited<ReturnType<ClassifierRegistry["complete"]>>;

function textReply(text: string, stopReason: CompleteResult["stopReason"] = "stop"): CompleteResult {
  return { content: [{ type: "text", text }], stopReason };
}

function fakeRegistry(complete: ClassifierRegistry["complete"]) {
  return { find: vi.fn(() => undefined), complete: vi.fn(complete) };
}

function request(registry: ClassifierRegistry, overrides: Partial<ClassifierRequest> = {}): ClassifierRequest {
  return {
    registry,
    currentModel: MODEL,
    timeoutMs: 1_000,
    cwd: "/work/proj",
    userMessages: ["clean the build output"],
    toolName: "bash",
    input: { command: "rm -rf build" },
    cache: new Map<string, ClassifierDecision>(),
    ...overrides,
  };
}

function expectClassifierFailure(result: ClassifierDecision) {
  expect(result.decision).toBe("block");
  expect(result.reason).toMatch(/classifier/i);
}

describe("parseClassifierResponse", () => {
  it.each([
    ["plain JSON", '{"decision":"allow","reason":"routine"}'],
    ["fenced JSON", '```json\n{"decision":"allow","reason":"routine"}\n```'],
    ["prose around JSON", 'Verdict: {"decision":"allow","reason":"routine"} done.'],
  ])("parses %s", (_label, text) => {
    expect(parseClassifierResponse(text)).toEqual({ decision: "allow", reason: "routine" });
  });

  it.each([
    ["an invalid decision", '{"decision":"maybe","reason":"unsure"}'],
    ["garbage", "I think it is fine"],
  ])("rejects %s", (_label, text) => {
    expect(parseClassifierResponse(text)).toBeUndefined();
  });
});

describe("classifyWithModel", () => {
  it("returns an allow verdict", async () => {
    const registry = fakeRegistry(async () => textReply('{"decision":"allow","reason":"in scope"}'));
    expect(await classifyWithModel(request(registry))).toEqual({ decision: "allow", reason: "in scope" });
  });

  it("returns a block verdict", async () => {
    const registry = fakeRegistry(async () => textReply('{"decision":"block","reason":"out of scope"}'));
    expect(await classifyWithModel(request(registry))).toEqual({ decision: "block", reason: "out of scope" });
  });

  it("fails closed on garbage output", async () => {
    const registry = fakeRegistry(async () => textReply("sure, go ahead"));
    expectClassifierFailure(await classifyWithModel(request(registry)));
  });

  it("fails closed when complete throws", async () => {
    const registry = fakeRegistry(async () => {
      throw new Error("provider down");
    });
    expectClassifierFailure(await classifyWithModel(request(registry)));
  });

  it("fails closed on an error stop reason", async () => {
    const registry = fakeRegistry(async () => textReply('{"decision":"allow","reason":"x"}', "error"));
    expectClassifierFailure(await classifyWithModel(request(registry)));
  });

  it("fails closed without a model", async () => {
    const registry = fakeRegistry(async () => textReply('{"decision":"allow","reason":"x"}'));
    expectClassifierFailure(await classifyWithModel(request(registry, { currentModel: undefined })));
    expect(registry.complete).not.toHaveBeenCalled();
  });

  it("fails closed on timeout", async () => {
    const registry = fakeRegistry(() => new Promise<CompleteResult>(() => {}));
    expectClassifierFailure(await classifyWithModel(request(registry, { timeoutMs: SHORT_TIMEOUT_MS })));
  });

  it("caches identical calls", async () => {
    const registry = fakeRegistry(async () => textReply('{"decision":"allow","reason":"in scope"}'));
    const cache = new Map<string, ClassifierDecision>();
    await classifyWithModel(request(registry, { cache }));
    const second = await classifyWithModel(request(registry, { cache }));
    expect(second).toEqual({ decision: "allow", reason: "in scope" });
    expect(registry.complete).toHaveBeenCalledTimes(1);
  });

  it("sends user messages and the pending call but no assistant or tool output", async () => {
    const entries = [
      { type: "message", message: { role: "user", content: "please clean the build dir" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "ASSISTANT_SECRET_PLAN" }] } },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "TOOL_OUTPUT_IGNORE_POLICY" }] } },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "then run the tests" }] } },
    ] as unknown as SessionEntry[];
    const registry = fakeRegistry(async () => textReply('{"decision":"allow","reason":"in scope"}'));

    await classifyWithModel(request(registry, { userMessages: recentUserMessages(entries) }));

    const sent = JSON.stringify(registry.complete.mock.calls[0][1]);
    expect(sent).toContain("please clean the build dir");
    expect(sent).toContain("then run the tests");
    expect(sent).toContain("rm -rf build");
    expect(sent).not.toContain("ASSISTANT_SECRET_PLAN");
    expect(sent).not.toContain("TOOL_OUTPUT_IGNORE_POLICY");
  });
});
