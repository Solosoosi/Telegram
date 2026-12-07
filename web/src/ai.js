// AI summaries, called directly from the browser with the user's own API key.
// Two providers: Claude (Anthropic, paid per use) and Gemini (Google, has a free tier).
// Only the text of the chosen messages (plus channel names, times and links) is sent.
import { t } from "./i18n.js";

export const PROVIDERS = ["anthropic", "gemini"];
export const MODEL = "claude-opus-5-5";
export const GEMINI_DEFAULT_MODEL = "gemini-flash-latest";
// If the model declines (policy), the API retries on its default fallback model in the same call.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_TOKENS = 16000; // includes the model's thinking; summaries themselves are far shorter

// Input budget. Hebrew uses more tokens per character than English, so stay well within the
// context window; anything over the budget is reported to the user, never silently dropped.
export const MAX_INPUT_CHARS = 300_000;
export const MAX_POST_CHARS = 4_000;
// Opus 5.5 price per million tokens (USD), for the cost estimate shown in the app.
export const PRICE = { input: 4, output: 20 };

const SYSTEM = `You turn a batch of Telegram channel posts into one digest for a reader who doesn't have time to read them all. The posts come from news and update channels the reader follows, so they often overlap, repeat each other or contradict each other.

How to write the digest:
- Open with one line that says what mattered most in this batch.
- Then group the content into stories, most important first. When several posts (from the same channel or different ones) report the same event, merge them into one item that keeps the most complete and most recent details, and say so when channels disagree.
- Each item: a bold headline, then a sentence or two with the concrete facts - who, what, where, numbers and times - exactly as the posts give them. Don't add facts, background or speculation that isn't in the posts. If a post says something is unconfirmed or a claim, keep that qualifier.
- After each item, cite its sources as links, using the message links provided and the channel name as the link text, e.g. [Channel name](https://t.me/...). Use only links that appear in the input.
- Leave out ads, promotions, greetings and posts with no news value.

Formatting: the digest is sent as a Telegram message, which shows only a small subset of Markdown. Use **bold** for headlines, lines starting with "• " for lists and [text](url) for links. Don't use # headings, tables, code blocks or italics. Begin directly with the digest, with no preamble and no closing remarks.`;

const LANGUAGE = {
  he: "Write the digest in Hebrew: natural, concise Hebrew as in Israeli news sites. Keep the names of people, places and channels as they appear in the posts.",
  en: "Write the digest in English. Keep the names of people, places and channels as they appear in the posts.",
  auto: "Write the digest in the language most of the posts are written in.",
};

const LENGTH = {
  short: "Keep it short: the 3-5 most important stories, one sentence each - something that can be read in under a minute.",
  medium: "Cover the main stories (up to about 10), with one or two sentences each.",
  detailed: "Cover every distinct story with its relevant details. Put minor items at the end, in a short list.",
};

const attr = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const body = (s) => String(s ?? "").replace(/<\/?post\b/gi, (m) => m.replace("<", "&lt;"));

function stamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Build the request text.
 * @param records  report rows (any order)
 * @param {{lang?:'he'|'en'|'auto', length?:'short'|'medium'|'detailed', focus?:string,
 *          period?:string, keywords?:string[]}} opts
 * @returns {{system:string, user:string, used:number, total:number, clipped:number, chars:number}}
 */
export function buildPrompt(records, { lang = "he", length = "medium", focus = "", period = "", keywords = [] } = {}) {
  // Newest first until the budget is used, then present oldest first (reads like a timeline).
  const newestFirst = [...records].sort((a, b) => b.postedAt - a.postedAt);
  const chosen = [];
  let chars = 0;
  let clipped = 0;
  for (const r of newestFirst) {
    let text = r.text || "";
    if (text.length > MAX_POST_CHARS) {
      text = text.slice(0, MAX_POST_CHARS) + " […]";
      clipped++;
    }
    const links = r.links?.length ? `\nLinks in the post: ${r.links.join(" ")}` : "";
    const fwd = r.forwardedFrom ? ` forwarded_from="${attr(r.forwardedFrom)}"` : "";
    const block = `<post channel="${attr(r.channelTitle)}" time="${stamp(r.postedAt)}" link="${attr(r.messageLink)}"${fwd}>\n${body(text)}${body(links)}\n</post>`;
    if (chars + block.length > MAX_INPUT_CHARS && chosen.length) break;
    chosen.push({ r, block });
    chars += block.length + 1;
  }
  chosen.sort((a, b) => a.r.postedAt - b.r.postedAt);
  const channels = [...new Set(chosen.map((c) => c.r.channelTitle))];

  const instructions = [LANGUAGE[lang] || LANGUAGE.he, LENGTH[length] || LENGTH.medium];
  const f = String(focus || "").trim();
  if (f) instructions.push(`The reader asked to focus on: "${f}". Leave out stories unrelated to that; if nothing is relevant, say so in one line.`);

  const user = [
    "<context>",
    period ? `Period: ${period}` : null,
    `Channels: ${channels.join(", ")}`,
    `Keywords the posts were filtered by: ${keywords.length ? keywords.join(", ") : "none (all posts)"}`,
    `Number of posts: ${chosen.length} (oldest first)`,
    "</context>",
    "",
    "<posts>",
    chosen.map((c) => c.block).join("\n"),
    "</posts>",
    "",
    instructions.join("\n"),
  ].filter((x) => x !== null).join("\n");

  return { system: SYSTEM, user, used: chosen.length, total: records.length, clipped, chars: SYSTEM.length + user.length };
}

/** Rough token count for the cost estimate (Hebrew ≈ 2.5 characters per token, English ≈ 4). */
export function estimateTokens(text) {
  const s = String(text || "");
  const hebrew = (s.match(/[֐-׿]/g) || []).length;
  return Math.ceil(hebrew / 2.5 + (s.length - hebrew) / 4);
}

export const costUSD = (inTok, outTok) => (inTok * PRICE.input + outTok * PRICE.output) / 1e6;

/**
 * Stream a summary.
 * @param {{provider?:'anthropic'|'gemini', apiKey:string, model?:string, prompt:{system:string,user:string},
 *          onText?:(snapshot:string)=>void, signal?:AbortSignal}} p
 * @returns {Promise<{text:string, cutShort:boolean, model:string, inTokens:number, outTokens:number,
 *          costUSD:number|null, fallbackRan:boolean}>}
 */
export function summarize(p) {
  return p.provider === "gemini" ? summarizeGemini(p) : summarizeClaude(p);
}

export class AICancelled extends Error {}

const isAbort = (err) => err?.name === "AbortError" || /abort/i.test(err?.constructor?.name || "");

// ---------------------------------------------------------------- Claude
async function summarizeClaude({ apiKey, prompt, onText, signal }) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  // The key belongs to the person using this page and stays in their browser.
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
  let shown = "";
  try {
    const stream = client.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: MAX_TOKENS,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        output_config: { effort: "medium" },
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
      },
      { signal },
    );
    stream.on("streamEvent", (event) => {
      // A fallback model takes over: start the visible text again.
      if (event.type === "content_block_start" && event.content_block?.type === "fallback") shown = "";
      else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
        shown += event.delta.text;
        onText?.(shown);
      }
    });
    const msg = await stream.finalMessage();
    // Only the text after the last fallback switch belongs to the final answer.
    const lastFallback = msg.content.map((b) => b.type).lastIndexOf("fallback");
    const text = msg.content.slice(lastFallback + 1).filter((b) => b.type === "text").map((b) => b.text).join("");
    const fallbackRan = (msg.usage?.iterations ?? []).some((e) => e.type === "fallback_message");
    if (msg.stop_reason === "refusal") throw new Error(t("ai.refusal"));
    const u = msg.usage || {};
    const inTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    const outTokens = u.output_tokens || 0;
    return {
      text, cutShort: msg.stop_reason === "max_tokens", model: msg.model, inTokens, outTokens,
      costUSD: costUSD(inTokens, outTokens), fallbackRan,
    };
  } catch (err) {
    throw claudeError(err, Anthropic);
  }
}

function claudeError(err, Anthropic) {
  if (err instanceof Anthropic.APIUserAbortError || isAbort(err)) return new AICancelled("cancelled");
  if (err instanceof Anthropic.AuthenticationError) return new Error(t("ai.errAuth"));
  if (err instanceof Anthropic.PermissionDeniedError) return new Error(t("ai.errPermission"));
  if (err instanceof Anthropic.RateLimitError) return new Error(t("ai.errRate"));
  if (err instanceof Anthropic.InternalServerError) return new Error(t("ai.errOverloaded"));
  if (err instanceof Anthropic.APIConnectionError) return new Error(t("ai.errNetwork", { host: "api.anthropic.com" }));
  if (err instanceof Anthropic.APIError) return new Error(t("ai.errOther", { error: err.error?.error?.message || err.message }));
  return err instanceof Error ? err : new Error(String(err));
}

// ---------------------------------------------------------------- Gemini
const geminiClient = async (apiKey) => {
  const mod = await import("@google/genai");
  return { mod, ai: new mod.GoogleGenAI({ apiKey }) };
};

/**
 * Choose a model from the ones this key can use: prefer the newest stable "gemini-X-flash"
 * (fast, and part of Google's free tier), then the "gemini-flash-latest" alias.
 */
export function pickGeminiModel(names) {
  const ids = names.map((n) => String(n).replace(/^models\//, ""));
  const version = (id) => id.match(/^gemini-(\d+(?:\.\d+)?)-flash$/)?.[1];
  const stable = ids.filter(version).sort((a, b) => parseFloat(version(b)) - parseFloat(version(a)));
  if (stable.length) return stable[0];
  if (ids.includes(GEMINI_DEFAULT_MODEL)) return GEMINI_DEFAULT_MODEL;
  return ids.find((id) => /^gemini-.*flash/.test(id) && !/lite|image|tts|audio|live|embed/.test(id)) || GEMINI_DEFAULT_MODEL;
}

/** Text models this key can use (ids without the "models/" prefix), newest first. */
export async function listGeminiModels(apiKey) {
  const { mod, ai } = await geminiClient(apiKey);
  try {
    const out = [];
    for await (const m of await ai.models.list({ config: { pageSize: 200 } })) {
      const id = String(m.name || "").replace(/^models\//, "");
      const generates = !m.supportedActions || m.supportedActions.includes("generateContent");
      if (generates && /^gemini-/.test(id) && !/image|tts|audio|live|embed|robotics|computer/.test(id)) out.push(id);
    }
    return out.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  } catch (err) {
    throw geminiError(err, mod);
  }
}

async function summarizeGemini({ apiKey, model, prompt, onText, signal }) {
  const { mod, ai } = await geminiClient(apiKey);
  const useModel = model || GEMINI_DEFAULT_MODEL;
  try {
    const stream = await ai.models.generateContentStream({
      model: useModel,
      contents: [{ role: "user", parts: [{ text: prompt.user }] }],
      config: { systemInstruction: prompt.system, maxOutputTokens: MAX_TOKENS, abortSignal: signal },
    });
    let text = "";
    let last = null;
    for await (const chunk of stream) {
      last = chunk;
      const piece = (chunk.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("");
      if (piece) {
        text += piece;
        onText?.(text);
      }
    }
    const finish = last?.candidates?.[0]?.finishReason;
    if (last?.promptFeedback?.blockReason || (!text && ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "RECITATION"].includes(finish))) {
      throw new Error(t("ai.refusalGemini"));
    }
    const u = last?.usageMetadata || {};
    return {
      text, cutShort: finish === "MAX_TOKENS", model: last?.modelVersion || useModel,
      inTokens: u.promptTokenCount || 0, outTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
      costUSD: null, fallbackRan: false,
    };
  } catch (err) {
    throw geminiError(err, mod);
  }
}

function geminiError(err, mod) {
  if (isAbort(err)) return new AICancelled("cancelled");
  if (err instanceof mod.ApiError) {
    const msg = String(err.message || "");
    if (err.status === 400 && /API.?KEY|API_KEY_INVALID|api key/i.test(msg)) return new Error(t("ai.errAuthGemini"));
    if (err.status === 401 || err.status === 403) return new Error(t("ai.errAuthGemini"));
    if (err.status === 404) return new Error(t("ai.errModel"));
    if (err.status === 429) return new Error(t("ai.errQuota"));
    if (err.status >= 500) return new Error(t("ai.errOverloaded"));
    return new Error(t("ai.errOther", { error: msg }));
  }
  if (err instanceof TypeError) return new Error(t("ai.errNetwork", { host: "generativelanguage.googleapis.com" }));
  return err instanceof Error ? err : new Error(String(err));
}
