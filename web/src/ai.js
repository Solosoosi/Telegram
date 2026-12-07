// AI summaries with Claude, called directly from the browser with the user's own API key.
// Only the text of the chosen messages (plus channel names, times and links) is sent.
import { t } from "./i18n.js";

export const MODEL = "claude-opus-5-5";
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
 * Stream a summary from Claude.
 * @param {{apiKey:string, prompt:{system:string,user:string}, onText?:(snapshot:string)=>void, signal?:AbortSignal}} p
 * @returns {Promise<{text:string, stopReason:string, model:string, usage:object, fallbackRan:boolean}>}
 */
export async function summarize({ apiKey, prompt, onText, signal }) {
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
    return { text, stopReason: msg.stop_reason, model: msg.model, usage: msg.usage || {}, fallbackRan };
  } catch (err) {
    throw friendlyAIError(err, Anthropic);
  }
}

export class AICancelled extends Error {}

function friendlyAIError(err, Anthropic) {
  if (err instanceof Anthropic.APIUserAbortError || err?.name === "AbortError") return new AICancelled("cancelled");
  if (err instanceof Anthropic.AuthenticationError) return new Error(t("ai.errAuth"));
  if (err instanceof Anthropic.PermissionDeniedError) return new Error(t("ai.errPermission"));
  if (err instanceof Anthropic.RateLimitError) return new Error(t("ai.errRate"));
  if (err instanceof Anthropic.InternalServerError) return new Error(t("ai.errOverloaded"));
  if (err instanceof Anthropic.APIConnectionError) return new Error(t("ai.errNetwork"));
  if (err instanceof Anthropic.APIError) return new Error(t("ai.errOther", { error: err.error?.error?.message || err.message }));
  return err instanceof Error ? err : new Error(String(err));
}
