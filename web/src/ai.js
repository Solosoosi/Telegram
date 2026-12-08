// AI summaries, called directly from the browser with the user's own API key.
// Two providers: Claude (Anthropic, paid per use) and Gemini (Google, has a free tier).
// Only the text of the chosen messages (plus channel names, times and links) is sent.
//
// Waiting is made visible: summarize() reports what it is doing (onStatus), retries on its
// own when the service is busy or rate-limited (with a countdown the page can show), and gives
// up with a clear message when the service sends nothing at all for STALL_MS.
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

// Waiting and retrying.
export const STALL_MS = 180_000; // give up when the service sends nothing for 3 minutes
export const CHECK_TIMEOUT_MS = 30_000; // "Check key"
export const ATTEMPTS = 3; // first try + 2 automatic retries
const BUSY_DELAYS = [4_000, 10_000]; // before retry 2 and 3 when the service is busy / unreachable
const MAX_RATE_WAIT_MS = 65_000; // wait out a per-minute limit, never a daily one

export const STYLES = ["topics", "headlines", "timeline"];
export const LENGTHS = ["short", "medium", "detailed"];
export const SPEEDS = ["fast", "balanced", "thorough"];

const SYSTEM = `You turn a batch of Telegram channel posts into one digest for a reader who doesn't have time to read them all. The posts come from news and update channels the reader follows, so they often overlap, repeat each other or contradict each other.

Rules for every digest:
- Use only what the posts say. Keep the concrete facts - who, what, where, numbers and times - exactly as the posts give them, and don't add facts, background or speculation. If a post says something is unconfirmed or a claim, keep that qualifier.
- When several posts (from the same channel or different ones) report the same event, merge them into one item that keeps the most complete and most recent details, and say so when channels disagree.
- Cite each item's sources as links, using the message links provided and the channel name as the link text, e.g. [Channel name](https://t.me/...). Use only links that appear in the input. Write the channel name in the digest's language, as the language instruction says.
- Leave out ads, promotions, greetings and posts with no news value.

Formatting: the digest is sent as a Telegram message, which shows only a small subset of Markdown. Use **bold** for headlines, lines starting with "• " for lists and [text](url) for links. Don't use # headings, tables, code blocks, italics, or invisible characters such as direction marks. Begin directly with the digest, with no preamble and no closing remarks. The request at the end of the user message says how to structure it.`;

const LANGUAGE = {
  he: "Write the whole digest in Hebrew: natural, concise Hebrew as on Israeli news sites, even when the posts are in another language. It is read right to left, so don't mix in words in Latin letters: write the names of people, companies, teams, places and products in Hebrew letters, the way Hebrew media spell them (Tesla → טסלה, SpaceX → ספייס אקס, Max Verstappen → מקס ורסטאפן, Red Bull → רד בול), and translate or transliterate channel names in link text too (Car News → חדשות רכב, Formula1 → פורמולה 1). Keep Latin letters only for something that has no Hebrew form at all, such as a model code (B7), and never at the start of a line.",
  en: "Write the whole digest in English, even when the posts are in another language. It is read left to right, so don't mix in words in other scripts: translate everything, and write the names of people, places and channels in English letters (transliterate them if they have no English name).",
  auto: "Write the whole digest in the language most of the posts are written in, and only in that language: write names and channel names in that language's script too, the way its media spell them.",
};

const STYLE = {
  topics: "Structure: open with one line that says what mattered most. Then the stories, most important first: each one a bold headline on its own line, then a sentence or two with the facts, then its sources.",
  headlines: 'Structure: only a list of headlines, most important first. One line per story, starting with "• ": a short sentence with the key fact, then its sources. No opening line and no paragraphs.',
  timeline: 'Structure: a timeline, oldest first. One line per event, starting with "• " and the time in bold (HH:MM, with the date when the posts span more than one day), then what happened in one sentence, then its sources. Put each event at the time it was first reported.',
};

const LENGTH = {
  short: "Keep it short: only the 3-5 most important stories, as briefly as the structure allows - something that can be read in under a minute.",
  medium: "Cover the main stories (up to about 10).",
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
 * @param {{lang?:'he'|'en'|'auto', length?:'short'|'medium'|'detailed', style?:'topics'|'headlines'|'timeline',
 *          focus?:string, period?:string, keywords?:string[]}} opts
 * @returns {{system:string, user:string, used:number, total:number, clipped:number, chars:number}}
 */
export function buildPrompt(records, { lang = "he", length = "medium", style = "topics", focus = "", period = "", keywords = [] } = {}) {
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

  const instructions = [LANGUAGE[lang] || LANGUAGE.he, STYLE[style] || STYLE.topics, LENGTH[length] || LENGTH.medium];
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

export const providerLabel = (p) => (p === "gemini" ? "Gemini" : "Claude");

// ---------------------------------------------------------------- errors
export class AICancelled extends Error {}

/** A failed summary. reason: "busy" | "rate" | "network" | "thinking" (retried) or "" / "timeout" (not). */
export class AIError extends Error {
  constructor(message, { reason = "", waitMs = null } = {}) {
    super(message);
    this.reason = reason;
    this.waitMs = waitMs;
  }
}

const isAbort = (err) => err?.name === "AbortError" || /abort/i.test(err?.constructor?.name || "");

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AICancelled("cancelled"));
    const done = () => {
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(done, ms);
    function stop() {
      clearTimeout(timer);
      reject(new AICancelled("cancelled"));
    }
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Run fn with its own abort signal and a watchdog: fn calls alive() whenever data arrives;
 * if nothing arrives for stallMs, the request is aborted and onStall() is thrown. Cancelling
 * the outer signal throws AICancelled - promptly, even if the SDK is slow to notice.
 */
async function guarded(outer, stallMs, onStall, fn) {
  if (outer?.aborted) throw new AICancelled("cancelled");
  const ctrl = new AbortController();
  let stalled = false;
  let timer = 0;
  let fail;
  const failed = new Promise((_, reject) => (fail = reject));
  failed.catch(() => {});
  const stop = (err) => {
    if (ctrl.signal.aborted) return;
    ctrl.abort();
    fail(err);
  };
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      stop(onStall());
    }, stallMs);
  };
  const onOuter = () => stop(new AICancelled("cancelled"));
  outer?.addEventListener("abort", onOuter, { once: true });
  alive();
  try {
    return await Promise.race([fn(ctrl.signal, alive), failed]);
  } catch (err) {
    if (stalled) throw onStall();
    if (outer?.aborted) throw new AICancelled("cancelled");
    throw err;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuter);
  }
}

/** How long to wait before the next try, or null when the error shouldn't be retried. */
export function retryDelay(err, attempt, attempts = ATTEMPTS) {
  if (!(err instanceof AIError) || attempt >= attempts) return null;
  if (err.reason === "rate") return err.waitMs;
  if (err.reason === "busy" || err.reason === "network") return BUSY_DELAYS[Math.min(attempt, BUSY_DELAYS.length) - 1];
  if (err.reason === "thinking") return 0;
  return null;
}

/** Seconds the server asks to wait (Google's RetryInfo / "retry in 12.3s", or a Retry-After header). */
export function retryAfterSeconds(text) {
  const m = String(text || "").match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"|retry in (\d+(?:\.\d+)?)\s*s/i);
  return m ? parseFloat(m[1] ?? m[2]) : null;
}

// ---------------------------------------------------------------- summarize
/**
 * Stream a summary, retrying by itself when the service is busy, rate-limited or unreachable.
 * @param {{provider?:'anthropic'|'gemini', apiKey:string, model?:string, speed?:'fast'|'balanced'|'thorough',
 *          prompt:{system:string,user:string}, onText?:(snapshot:string)=>void,
 *          onStatus?:(s:{phase:'sending'|'waiting'|'thinking'|'retry', attempt:number, of:number,
 *                        waitMs?:number, until?:number, reason?:string})=>void,
 *          signal?:AbortSignal, stallMs?:number}} p
 * @returns {Promise<{text:string, cutShort:boolean, model:string, inTokens:number, outTokens:number,
 *          costUSD:number|null, fallbackRan:boolean, attempts:number}>}
 */
export async function summarize(p) {
  const provider = p.provider === "gemini" ? "gemini" : "anthropic";
  const run = provider === "gemini" ? summarizeGemini : summarizeClaude;
  const status = p.onStatus || (() => {});
  const stallMs = p.stallMs ?? STALL_MS;
  const onStall = () =>
    new AIError(t("ai.errTimeout", { service: providerLabel(provider), min: Math.round(stallMs / 60000) || 1 }), { reason: "timeout" });
  const ctx = { noThinking: false }; // set when the model rejects the thinking settings
  for (let attempt = 1; ; attempt++) {
    status({ phase: "sending", attempt, of: ATTEMPTS });
    try {
      const res = await guarded(p.signal, stallMs, onStall, (signal, alive) =>
        run({ ...p, signal, alive, ctx, status: (s) => status({ ...s, attempt, of: ATTEMPTS }) }));
      return { ...res, attempts: attempt };
    } catch (err) {
      if (err instanceof AICancelled) throw err;
      const wait = retryDelay(err, attempt);
      if (wait == null) throw err;
      if (err.reason === "thinking") ctx.noThinking = true;
      p.onText?.("");
      if (wait > 0) {
        status({ phase: "retry", attempt: attempt + 1, of: ATTEMPTS, waitMs: wait, until: Date.now() + wait, reason: err.reason });
        await sleep(wait, p.signal);
      }
    }
  }
}

// ---------------------------------------------------------------- Claude
const EFFORT = { fast: "low", balanced: "medium", thorough: "high" };

async function summarizeClaude({ apiKey, prompt, onText, signal, alive, status, speed }) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  // The key belongs to the person using this page and stays in their browser.
  // Retries are done by summarize(), so the page can show them.
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 0 });
  let shown = "";
  try {
    const stream = client.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: MAX_TOKENS,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        output_config: { effort: EFFORT[speed] || EFFORT.balanced },
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
      },
      { signal },
    );
    stream.on("streamEvent", (event) => {
      alive();
      if (event.type === "message_start") status({ phase: "waiting" });
      // A fallback model takes over: start the visible text again.
      else if (event.type === "content_block_start" && event.content_block?.type === "fallback") {
        shown = "";
        onText?.("");
      } else if (event.type === "content_block_delta") {
        if (event.delta?.type === "text_delta") {
          shown += event.delta.text;
          onText?.(shown);
        } else if (event.delta?.type === "thinking_delta") status({ phase: "thinking" });
      }
    });
    const msg = await stream.finalMessage();
    // Only the text after the last fallback switch belongs to the final answer.
    const lastFallback = msg.content.map((b) => b.type).lastIndexOf("fallback");
    const text = msg.content.slice(lastFallback + 1).filter((b) => b.type === "text").map((b) => b.text).join("");
    const fallbackRan = (msg.usage?.iterations ?? []).some((e) => e.type === "fallback_message");
    if (msg.stop_reason === "refusal") throw new AIError(t("ai.refusal"));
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

const header = (headers, name) => (typeof headers?.get === "function" ? headers.get(name) : headers?.[name]) ?? null;
const clampWait = (ms) => Math.min(MAX_RATE_WAIT_MS, Math.max(5_000, ms));

function claudeError(err, Anthropic) {
  if (err instanceof AICancelled || err instanceof AIError) return err;
  if (err instanceof Anthropic.APIUserAbortError || isAbort(err)) return new AICancelled("cancelled");
  if (err instanceof Anthropic.AuthenticationError) return new AIError(t("ai.errAuth"));
  if (err instanceof Anthropic.PermissionDeniedError) return new AIError(t("ai.errPermission"));
  if (err instanceof Anthropic.RateLimitError) {
    const sec = parseFloat(header(err.headers, "retry-after"));
    return new AIError(t("ai.errRate"), { reason: "rate", waitMs: clampWait(Number.isFinite(sec) ? (sec + 1) * 1000 : 20_000) });
  }
  if (err instanceof Anthropic.InternalServerError) return new AIError(t("ai.errOverloaded", { service: "Claude" }), { reason: "busy" });
  if (err instanceof Anthropic.APIConnectionError) return new AIError(t("ai.errNetwork", { host: "api.anthropic.com" }), { reason: "network" });
  if (err instanceof Anthropic.APIError) {
    // Errors that arrive in the middle of a stream carry their type in the body.
    const type = err.error?.error?.type || err.error?.type || "";
    if (type === "overloaded_error" || type === "api_error") return new AIError(t("ai.errOverloaded", { service: "Claude" }), { reason: "busy" });
    if (type === "rate_limit_error") return new AIError(t("ai.errRate"), { reason: "rate", waitMs: 20_000 });
    return new AIError(t("ai.errOther", { error: err.error?.error?.message || err.message }));
  }
  return err instanceof Error ? err : new Error(String(err));
}

// ---------------------------------------------------------------- Gemini
const geminiClient = async (apiKey) => {
  const mod = await import("@google/genai");
  return { mod, ai: new mod.GoogleGenAI({ apiKey }) };
};

/**
 * Thinking settings for a Gemini model. Thought summaries are streamed (so the page can show
 * "thinking" and knows the request is alive); how much it thinks follows the speed setting.
 * Gemini 3 models take a level, 2.5 models a token budget; older models just ignore includeThoughts.
 */
export function geminiThinking(model, speed = "balanced") {
  const id = String(model || "");
  const cfg = { includeThoughts: true };
  if (/^gemini-3|^gemini-(?:flash|pro)-latest$/.test(id)) cfg.thinkingLevel = { fast: "LOW", balanced: "MEDIUM", thorough: "HIGH" }[speed] || "MEDIUM";
  else if (/^gemini-2\.5/.test(id)) cfg.thinkingBudget = { fast: 512, balanced: 2048, thorough: -1 }[speed] ?? 2048;
  return cfg;
}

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
export async function listGeminiModels(apiKey, { timeoutMs = CHECK_TIMEOUT_MS, signal } = {}) {
  const { mod, ai } = await geminiClient(apiKey);
  const onStall = () => new AIError(t("aiset.checkTimeout", { s: Math.round(timeoutMs / 1000) }), { reason: "timeout" });
  try {
    return await guarded(signal, timeoutMs, onStall, async (abortSignal) => {
      const out = [];
      for await (const m of await ai.models.list({ config: { pageSize: 200, abortSignal } })) {
        const id = String(m.name || "").replace(/^models\//, "");
        const generates = !m.supportedActions || m.supportedActions.includes("generateContent");
        if (generates && /^gemini-/.test(id) && !/image|tts|audio|live|embed|robotics|computer/.test(id)) out.push(id);
      }
      return out.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    });
  } catch (err) {
    throw geminiError(err, mod);
  }
}

async function summarizeGemini({ apiKey, model, prompt, onText, signal, alive, status, speed, ctx }) {
  const { mod, ai } = await geminiClient(apiKey);
  const useModel = model || GEMINI_DEFAULT_MODEL;
  const config = { systemInstruction: prompt.system, maxOutputTokens: MAX_TOKENS, abortSignal: signal };
  if (!ctx?.noThinking) config.thinkingConfig = geminiThinking(useModel, speed);
  try {
    const stream = await ai.models.generateContentStream({
      model: useModel,
      contents: [{ role: "user", parts: [{ text: prompt.user }] }],
      config,
    });
    alive();
    status({ phase: "waiting" });
    let text = "";
    let last = null;
    for await (const chunk of stream) {
      alive();
      last = chunk;
      const parts = chunk.candidates?.[0]?.content?.parts || [];
      if (parts.some((p) => p.thought)) status({ phase: "thinking" });
      const piece = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("");
      if (piece) {
        text += piece;
        onText?.(text);
      }
    }
    const finish = last?.candidates?.[0]?.finishReason;
    if (last?.promptFeedback?.blockReason || (!text && ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "RECITATION"].includes(finish))) {
      throw new AIError(t("ai.refusalGemini"));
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
  if (err instanceof AICancelled || err instanceof AIError) return err;
  if (isAbort(err)) return new AICancelled("cancelled");
  if (err instanceof mod.ApiError) {
    const msg = String(err.message || "");
    const status = err.status;
    if (status === 400 && /API.?KEY|API_KEY_INVALID|api key/i.test(msg)) return new AIError(t("ai.errAuthGemini"));
    // A model that doesn't take these thinking settings: try again without them.
    if (status === 400 && /think/i.test(msg)) return new AIError(t("ai.errOther", { error: msg }), { reason: "thinking" });
    if (status === 401 || status === 403) return new AIError(t("ai.errAuthGemini"));
    if (status === 404) return new AIError(t("ai.errModel"));
    if (status === 429) {
      // Free tier: a per-minute limit passes in seconds; a daily one only resets the next day.
      if (/PerDay/i.test(msg)) return new AIError(t("ai.errQuotaDay"));
      const sec = retryAfterSeconds(msg);
      const waitMs = Math.round(((sec ?? 30) + 1) * 1000);
      if (waitMs > MAX_RATE_WAIT_MS) return new AIError(t("ai.errQuota"));
      return new AIError(t("ai.errRateGemini"), { reason: "rate", waitMs: clampWait(waitMs) });
    }
    if (status >= 500) return new AIError(t("ai.errOverloaded", { service: "Gemini" }), { reason: "busy" });
    return new AIError(t("ai.errOther", { error: msg }));
  }
  if (err instanceof TypeError) return new AIError(t("ai.errNetwork", { host: "generativelanguage.googleapis.com" }), { reason: "network" });
  return err instanceof Error ? err : new Error(String(err));
}
