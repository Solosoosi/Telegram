import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLang } from "../src/i18n.js";

// A fake Google SDK: the stream and errors are controlled by each test.
const gemini = { chunks: [], error: null, models: [], lastRequest: null };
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
          gemini.lastRequest = req;
          if (gemini.error) throw gemini.error;
          return (async function* () {
            for (const c of gemini.chunks) yield c;
          })();
        },
        list: async () => (async function* () {
          if (gemini.error) throw gemini.error;
          for (const m of gemini.models) yield m;
        })(),
      };
    }
  }
  return { GoogleGenAI, ApiError, __ApiError: ApiError };
});

const { listGeminiModels, pickGeminiModel, summarize, AICancelled } = await import("../src/ai.js");
const { __ApiError: ApiError } = await import("@google/genai");

beforeEach(() => {
  setLang("he", { persist: false });
  Object.assign(gemini, { chunks: [], error: null, models: [], lastRequest: null });
});
afterEach(() => setLang("en", { persist: false }));

const chunk = (parts, extra = {}) => ({ candidates: [{ content: { parts }, ...extra }], ...extra.top });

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
});

describe("Gemini summaries", () => {
  const prompt = { system: "SYS", user: "USER" };
  it("streams text, skips thoughts, reports usage and no cost", async () => {
    gemini.chunks = [
      chunk([{ text: "planning…", thought: true }]),
      chunk([{ text: "**כותרת**\n" }]),
      { ...chunk([{ text: "• פריט" }], { finishReason: "STOP" }), usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 10 }, modelVersion: "gemini-3-flash" },
    ];
    const seen = [];
    const res = await summarize({ provider: "gemini", apiKey: "k", model: "gemini-3-flash", prompt, onText: (s) => seen.push(s) });
    expect(res.text).toBe("**כותרת**\n• פריט");
    expect(seen.at(-1)).toBe(res.text);
    expect(res).toMatchObject({ model: "gemini-3-flash", inTokens: 120, outTokens: 40, costUSD: null, cutShort: false });
    expect(gemini.lastRequest.config.systemInstruction).toBe("SYS");
    expect(gemini.lastRequest.contents[0].parts[0].text).toBe("USER");
  });
  it("flags a cut-short answer", async () => {
    gemini.chunks = [chunk([{ text: "חלקי" }], { finishReason: "MAX_TOKENS" })];
    expect((await summarize({ provider: "gemini", apiKey: "k", prompt })).cutShort).toBe(true);
  });
  it("explains safety blocks", async () => {
    gemini.chunks = [{ candidates: [], promptFeedback: { blockReason: "SAFETY" } }];
    await expect(summarize({ provider: "gemini", apiKey: "k", prompt })).rejects.toThrow(/Gemini חסם/);
  });
  it("maps API errors to friendly Hebrew messages", async () => {
    const cases = [
      [new ApiError({ status: 400, message: "API key not valid. Please pass a valid API key." }), /מפתח ה-API של Gemini נדחה/],
      [new ApiError({ status: 429, message: "Resource exhausted" }), /המכסה החינמית/],
      [new ApiError({ status: 404, message: "models/x is not found" }), /לא זמין למפתח/],
      [new ApiError({ status: 503, message: "overloaded" }), /עמוס/],
      [new TypeError("Failed to fetch"), /generativelanguage\.googleapis\.com/],
    ];
    for (const [err, re] of cases) {
      gemini.error = err;
      await expect(summarize({ provider: "gemini", apiKey: "k", prompt })).rejects.toThrow(re);
    }
  });
  it("cancels cleanly", async () => {
    gemini.error = Object.assign(new Error("aborted"), { name: "AbortError" });
    await expect(summarize({ provider: "gemini", apiKey: "k", prompt })).rejects.toBeInstanceOf(AICancelled);
  });
});
