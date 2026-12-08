import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLang } from "../src/i18n.js";

// A fake Google SDK: each call takes the next error from `errors` (then `error`), else streams `chunks`.
const gemini = { chunks: [], error: null, errors: [], hang: false, models: [], requests: [] };
vi.mock("@google/genai", () => {
  class ApiError extends Error {
    constructor({ message, status }) {
      super(message);
      this.status = status;
    }
  }
  class GoogleGenAI {
    constructor({ apiKey }) {
      this.apiKey = apiKey;
      this.models = {
        generateContentStream: async (req) => {
          gemini.requests.push(structuredClone({ ...req, config: { ...req.config, abortSignal: undefined } }));
          if (gemini.hang) return new Promise(() => {}); // never answers
          const err = gemini.errors.length ? gemini.errors.shift() : gemini.error;
          if (err) throw err;
          return (async function* () {
            for (const c of gemini.chunks) {
              if (c.delayMs) await new Promise((r) => setTimeout(r, c.delayMs));
              yield c;
            }
          })();
        },
        list: async () => (async function* () {
          if (gemini.hang) await new Promise(() => {});
          if (gemini.error) throw gemini.error;
          for (const m of gemini.models) yield m;
        })(),
      };
    }
  }
  return { GoogleGenAI, ApiError, __ApiError: ApiError };
});

// A fake Anthropic SDK with the error classes the app tells apart.
const claude = { events: [], final: null, error: null, errors: [], requests: [] };
vi.mock("@anthropic-ai/sdk", () => {
  class APIError extends Error {
    constructor(status, error, message, headers) {
      super(message);
      Object.assign(this, { status, error, headers });
    }
  }
  const sub = () => class extends APIError {};
  class Anthropic {
    constructor(opts) {
      this.opts = opts;
      this.beta = {
        messages: {
          stream: (req, reqOpts) => {
            claude.requests.push({ req, client: opts, reqOpts });
            const err = claude.errors.length ? claude.errors.shift() : claude.error;
            const handlers = [];
            return {
              on(name, fn) {
                if (name === "streamEvent") handlers.push(fn);
                return this;
              },
              async finalMessage() {
                await Promise.resolve();
                if (err) throw err;
                for (const e of claude.events) for (const h of handlers) h(e);
                return claude.final;
              },
            };
          },
        },
      };
    }
  }
  Object.assign(Anthropic, {
    APIError, APIUserAbortError: sub(), AuthenticationError: sub(), PermissionDeniedError: sub(), RateLimitError: sub(),
    InternalServerError: sub(), APIConnectionError: sub(),
  });
  return { default: Anthropic };
});

const ai = await import("../src/ai.js");
const { listGeminiModels, pickGeminiModel, summarize, AICancelled, AIError, geminiThinking, retryDelay, retryAfterSeconds } = ai;
const { __ApiError: ApiError } = await import("@google/genai");
const { default: Anthropic } = await import("@anthropic-ai/sdk");

beforeEach(() => {
  setLang("he", { persist: false });
  Object.assign(gemini, { chunks: [], error: null, errors: [], hang: false, models: [], requests: [] });
  Object.assign(claude, { events: [], final: null, error: null, errors: [], requests: [] });
});
afterEach(() => {
  vi.useRealTimers();
  setLang("en", { persist: false });
});

const chunk = (parts, extra = {}) => ({ candidates: [{ content: { parts }, ...extra }], ...extra.top });
const prompt = { system: "SYS", user: "USER" };
const ok = (text = "תקציר") => [chunk([{ text }], { finishReason: "STOP" })];
const busy = () => new ApiError({ status: 503, message: '{"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}' });
/** Run summarize() with fake timers, moving the clock forward until it settles. */
async function withClock(opts, stepMs = 1000, maxMs = 120_000) {
  vi.useFakeTimers();
  let settled = false;
  const p = summarize(opts).finally(() => (settled = true));
  p.catch(() => {});
  for (let t = 0; t < maxMs && !settled; t += stepMs) await vi.advanceTimersByTimeAsync(stepMs);
  return p;
}

describe("Gemini model choice", () => {
  it("prefers the newest stable flash model", () => {
    expect(pickGeminiModel(["models/gemini-2.5-flash", "models/gemini-3-flash", "models/gemini-3-flash-preview", "models/gemini-3-pro"]))
      .toBe("gemini-3-flash");
    expect(pickGeminiModel(["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite"])).toBe("gemini-2.5-flash");
  });
  it("falls back to the latest alias, then any flash model", () => {
    expect(pickGeminiModel(["gemini-flash-latest", "gemini-3-flash-preview"])).toBe("gemini-flash-latest");
    expect(pickGeminiModel(["gemini-3-flash-preview", "gemini-3-flash-image"])).toBe("gemini-3-flash-preview");
    expect(pickGeminiModel([])).toBe("gemini-flash-latest");
  });
  it("lists only text models", async () => {
    gemini.models = [
      { name: "models/gemini-2.5-flash", supportedActions: ["generateContent"] },
      { name: "models/gemini-2.5-flash-image", supportedActions: ["generateContent"] },
      { name: "models/text-embedding-004", supportedActions: ["embedContent"] },
      { name: "models/gemini-3-flash", supportedActions: ["generateContent", "countTokens"] },
    ];
    expect(await listGeminiModels("k")).toEqual(["gemini-3-flash", "gemini-2.5-flash"]);
  });
  it("gives up checking a key when Google doesn't answer", async () => {
    gemini.hang = true;
    await expect(listGeminiModels("k", { timeoutMs: 30 })).rejects.toThrow(/Google לא ענתה/);
  });
  it("thinks as much as the speed setting asks", () => {
    expect(geminiThinking("gemini-3-flash", "fast")).toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
    expect(geminiThinking("gemini-flash-latest")).toEqual({ includeThoughts: true, thinkingLevel: "MEDIUM" });
    expect(geminiThinking("gemini-2.5-flash", "thorough")).toEqual({ includeThoughts: true, thinkingBudget: -1 });
    expect(geminiThinking("gemini-2.5-flash", "fast")).toEqual({ includeThoughts: true, thinkingBudget: 512 });
    expect(geminiThinking("gemini-2.0-flash", "fast")).toEqual({ includeThoughts: true });
  });
});

describe("Gemini summaries", () => {
  it("streams text, skips thoughts, reports usage and no cost", async () => {
    gemini.chunks = [
      chunk([{ text: "planning…", thought: true }]),
      chunk([{ text: "**כותרת**\n" }]),
      { ...chunk([{ text: "• פריט" }], { finishReason: "STOP" }), usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 10 }, modelVersion: "gemini-3-flash" },
    ];
    const seen = [];
    const phases = [];
    const res = await summarize({
      provider: "gemini", apiKey: "k", model: "gemini-3-flash", speed: "fast", prompt, onText: (s) => seen.push(s), onStatus: (s) => phases.push(s.phase),
    });
    expect(res.text).toBe("**כותרת**\n• פריט");
    expect(seen.at(-1)).toBe(res.text);
    expect(res).toMatchObject({ model: "gemini-3-flash", inTokens: 120, outTokens: 40, costUSD: null, cutShort: false, attempts: 1 });
    expect(phases).toEqual(["sending", "waiting", "thinking"]);
    const req = gemini.requests[0];
    expect(req.config.systemInstruction).toBe("SYS");
    expect(req.config.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
    expect(req.contents[0].parts[0].text).toBe("USER");
  });
  it("flags a cut-short answer", async () => {
    gemini.chunks = [chunk([{ text: "חלקי" }], { finishReason: "MAX_TOKENS" })];
    expect((await summarize({ provider: "gemini", apiKey: "k", prompt })).cutShort).toBe(true);
  });
  it("explains safety blocks", async () => {
    gemini.chunks = [{ candidates: [], promptFeedback: { blockReason: "SAFETY" } }];
    await expect(summarize({ provider: "gemini", apiKey: "k", prompt })).rejects.toThrow(/Gemini חסם/);
  });
  it("doesn't retry errors that won't go away by themselves", async () => {
    const cases = [
      [new ApiError({ status: 400, message: "API key not valid. Please pass a valid API key." }), /מפתח ה-API של Gemini נדחה/],
      [new ApiError({ status: 403, message: "PERMISSION_DENIED" }), /מפתח ה-API של Gemini נדחה/],
      [new ApiError({ status: 404, message: "models/x is not found" }), /לא זמין למפתח/],
      [new ApiError({ status: 429, message: "Quota exceeded for metric: generate_content_free_tier_requests, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier" }), /המכסה היומית/],
      [new ApiError({ status: 429, message: '{"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"300s"}]}' }), /המכסה החינמית/],
    ];
    for (const [err, re] of cases) {
      gemini.requests = [];
      gemini.error = err;
      await expect(summarize({ provider: "gemini", apiKey: "k", prompt })).rejects.toThrow(re);
      expect(gemini.requests).toHaveLength(1);
    }
  });
  it("retries by itself when Gemini is busy, and says so", async () => {
    gemini.errors = [busy()];
    gemini.chunks = ok();
    const statuses = [];
    const texts = [];
    const res = await withClock({ provider: "gemini", apiKey: "k", prompt, onStatus: (s) => statuses.push(s), onText: (s) => texts.push(s) });
    expect(res).toMatchObject({ text: "תקציר", attempts: 2 });
    expect(statuses.find((s) => s.phase === "retry")).toMatchObject({ attempt: 2, of: 3, waitMs: 4000, reason: "busy" });
    expect(texts[0]).toBe(""); // the screen is cleared before trying again
  });
  it("waits as long as Google asks after a per-minute limit", async () => {
    gemini.errors = [new ApiError({ status: 429, message: '{"error":{"code":429,"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"7s"}]}}' })];
    gemini.chunks = ok();
    const statuses = [];
    const res = await withClock({ provider: "gemini", apiKey: "k", prompt, onStatus: (s) => statuses.push(s) });
    expect(res.attempts).toBe(2);
    expect(statuses.find((s) => s.phase === "retry")).toMatchObject({ waitMs: 8000, reason: "rate" });
  });
  it("gives up after three busy answers", async () => {
    gemini.error = busy();
    await expect(withClock({ provider: "gemini", apiKey: "k", prompt })).rejects.toThrow(/Gemini עמוס/);
    expect(gemini.requests).toHaveLength(3);
  });
  it("retries network failures and then names the server", async () => {
    gemini.error = new TypeError("Failed to fetch");
    await expect(withClock({ provider: "gemini", apiKey: "k", prompt })).rejects.toThrow(/generativelanguage\.googleapis\.com/);
    expect(gemini.requests).toHaveLength(3);
  });
  it("tries again without thinking settings when the model rejects them", async () => {
    gemini.errors = [new ApiError({ status: 400, message: "Thinking level is not supported for this model." })];
    gemini.chunks = ok();
    const res = await summarize({ provider: "gemini", apiKey: "k", model: "gemini-3-flash", prompt });
    expect(res.attempts).toBe(2);
    expect(gemini.requests[0].config.thinkingConfig).toBeDefined();
    expect(gemini.requests[1].config.thinkingConfig).toBeUndefined();
  });
  it("stops waiting when nothing arrives (time limit)", async () => {
    gemini.hang = true;
    const err = await summarize({ provider: "gemini", apiKey: "k", prompt, stallMs: 40 }).catch((e) => e);
    expect(err).toBeInstanceOf(AIError);
    expect(err.reason).toBe("timeout");
    expect(err.message).toMatch(/Gemini לא שלח כלום/);
    expect(gemini.requests).toHaveLength(1); // a timeout isn't retried
  });
  it("keeps waiting while text keeps arriving", async () => {
    gemini.chunks = [1, 2, 3, 4].map((i) => ({ ...chunk([{ text: `${i}` }]), delayMs: 25 }));
    const res = await summarize({ provider: "gemini", apiKey: "k", prompt, stallMs: 60 });
    expect(res.text).toBe("1234");
  });
  it("cancels cleanly, also while waiting to retry", async () => {
    gemini.error = Object.assign(new Error("aborted"), { name: "AbortError" });
    await expect(summarize({ provider: "gemini", apiKey: "k", prompt })).rejects.toBeInstanceOf(AICancelled);

    vi.useFakeTimers();
    gemini.requests = [];
    gemini.error = busy();
    const ctrl = new AbortController();
    const p = summarize({ provider: "gemini", apiKey: "k", prompt, signal: ctrl.signal });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(1000); // first try failed; waiting 4 s
    ctrl.abort();
    await expect(p).rejects.toBeInstanceOf(AICancelled);
    expect(gemini.requests).toHaveLength(1);
  });
});

describe("Claude summaries", () => {
  const final = (text, extra = {}) => ({
    content: [{ type: "text", text }], model: "claude-opus-5-5", stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 200 }, ...extra,
  });
  it("streams with the chosen effort and its own retries off", async () => {
    claude.events = [
      { type: "message_start" },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "…" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "שלום" } },
    ];
    claude.final = final("שלום");
    const phases = [];
    const res = await summarize({ provider: "anthropic", apiKey: "sk-ant-x", speed: "fast", prompt, onStatus: (s) => phases.push(s.phase) });
    expect(res).toMatchObject({ text: "שלום", model: "claude-opus-5-5", inTokens: 1000, outTokens: 200, attempts: 1 });
    expect(res.costUSD).toBeCloseTo(0.008, 6);
    expect(phases).toEqual(["sending", "waiting", "thinking"]);
    const { req, client } = claude.requests[0];
    expect(client).toMatchObject({ maxRetries: 0, dangerouslyAllowBrowser: true });
    expect(req.output_config).toEqual({ effort: "low" });
    expect(req.model).toBe("claude-opus-5-5");
    expect(req.thinking).toBeUndefined(); // thinking is always on for this model; effort sets its depth
  });
  it("retries when overloaded and honours retry-after", async () => {
    claude.errors = [
      new Anthropic.InternalServerError(529, { type: "error", error: { type: "overloaded_error" } }, "Overloaded"),
      new Anthropic.RateLimitError(429, {}, "rate", new Headers({ "retry-after": "7" })),
    ];
    claude.final = final("אחרי שתי טעויות");
    const statuses = [];
    const res = await withClock({ provider: "anthropic", apiKey: "k", prompt, onStatus: (s) => statuses.push(s) });
    expect(res).toMatchObject({ text: "אחרי שתי טעויות", attempts: 3 });
    expect(statuses.filter((s) => s.phase === "retry").map((s) => [s.reason, s.waitMs])).toEqual([["busy", 4000], ["rate", 8000]]);
  });
  it("treats an overloaded error inside the stream as busy", async () => {
    claude.errors = [new Anthropic.APIError(undefined, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "Overloaded")];
    claude.final = final("בסדר");
    expect((await withClock({ provider: "anthropic", apiKey: "k", prompt })).attempts).toBe(2);
  });
  it("doesn't retry a rejected key", async () => {
    claude.error = new Anthropic.AuthenticationError(401, {}, "invalid x-api-key");
    await expect(summarize({ provider: "anthropic", apiKey: "k", prompt })).rejects.toThrow(/Anthropic נדחה/);
    expect(claude.requests).toHaveLength(1);
  });
});

describe("retry rules", () => {
  it("waits longer each time and stops after the last attempt", () => {
    const busyErr = new AIError("x", { reason: "busy" });
    expect([1, 2, 3].map((a) => retryDelay(busyErr, a))).toEqual([4000, 10000, null]);
    expect(retryDelay(new AIError("x", { reason: "rate", waitMs: 12_000 }), 1)).toBe(12_000);
    expect(retryDelay(new AIError("x", { reason: "thinking" }), 1)).toBe(0);
    expect(retryDelay(new AIError("x", { reason: "timeout" }), 1)).toBeNull();
    expect(retryDelay(new AIError("x"), 1)).toBeNull();
    expect(retryDelay(new Error("x"), 1)).toBeNull();
  });
  it("reads how long the server asks to wait", () => {
    expect(retryAfterSeconds('{"retryDelay": "12s"}')).toBe(12);
    expect(retryAfterSeconds("Please retry in 3.5s.")).toBe(3.5);
    expect(retryAfterSeconds("")).toBeNull();
  });
});
