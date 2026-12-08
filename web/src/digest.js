// Formatting for summaries/digests (pure: no DOM, no network).
//
// Summaries use a tiny Markdown subset that Telegram can show:
//   **bold**, [text](https://link) and lines starting with "• ".
// This module turns that text into tokens (for safe on-page rendering), into Telegram
// messages with formatting entities, and into plain text (Excel / clipboard).
// It also builds a basic digest without AI (fallback and demo).
import { collapseRepeats } from "./core.js";
import { t } from "./i18n.js";

const SAFE_URL = /^https?:\/\//i;
// A space between "]" and "(" is tolerated: models sometimes write one.
const INLINE = /\*\*(.+?)\*\*|\[([^\]\n]+)\][ \t]?\((https?:\/\/[^\s)]+)\)/g;
// Invisible direction marks and embeddings. Models (and copied text) scatter them around, where
// they break the link syntax and fight the direction we set; we add our own when sending.
const BIDI_CONTROLS = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g;
const RLM = "\u200f";
const LRM = "\u200e";

/** "rtl" when a text is mostly Hebrew or Arabic letters (links don't count), else "ltr". */
export function textDirection(text) {
  const s = String(text || "").replace(/\(https?:\/\/[^\s)]*\)|https?:\/\/\S+/g, "");
  const rtl = (s.match(/[\u0590-\u05ff\u0600-\u06ff\ufb1d-\ufb4f]/g) || []).length;
  const ltr = (s.match(/[A-Za-z\u00c0-\u024f\u0400-\u04ff]/g) || []).length;
  return rtl > ltr ? "rtl" : "ltr";
}

/**
 * The mark that pins a line's direction. Telegram (and most apps) lay out each line by its first
 * letter, so a Hebrew line that starts with a Latin name would otherwise be shown left to right.
 */
export const directionMark = (text) => (textDirection(text) === "rtl" ? RLM : LRM);
export const TELEGRAM_LIMIT = 4096;

/** Clean up model output: unify bullets, turn # headings into bold lines. */
export function normalizeDigest(text) {
  return String(text || "")
    .replace(BIDI_CONTROLS, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
      if (h) return /^\*\*.*\*\*$/.test(h[1].trim()) ? h[1].trim() : `**${h[1].trim()}**`;
      return line.replace(/^(\s*)[-*]\s+/, "$1• ");
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Split one line into tokens: {text, bold?, url?}. Unsafe link targets become plain text. */
export function parseInline(line, bold = false) {
  const out = [];
  let last = 0;
  for (const m of String(line).matchAll(INLINE)) {
    if (m.index > last) out.push({ text: line.slice(last, m.index), bold });
    if (m[1] != null) out.push(...parseInline(m[1], true));
    else if (SAFE_URL.test(m[3])) out.push({ text: m[2], bold, url: m[3] });
    else out.push({ text: m[2], bold });
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push({ text: line.slice(last), bold });
  return out.filter((tok) => tok.text);
}

/** Lines of tokens, ready to render. */
export const digestLines = (text) => normalizeDigest(text).split("\n").map((l) => parseInline(l));

/** One line of tokens as plain text: links become "text (url)". */
export const tokensToPlain = (toks) =>
  toks.map((tok) => (tok.url && tok.url !== tok.text ? `${tok.text} (${tok.url})` : tok.text)).join("");

/** Plain text for the clipboard or Excel (each line starts with the text's direction mark). */
export function toPlain(text) {
  const mark = directionMark(text);
  return digestLines(text).map((toks) => (toks.length ? mark + tokensToPlain(toks) : "")).join("\n");
}

/**
 * Telegram messages with formatting entities (offsets in UTF-16 units, as Telegram expects
 * and as JS strings count). Long digests are split on line boundaries.
 * @returns {{text:string, entities:{type:'bold'|'link', offset:number, length:number, url?:string}[]}[]}
 */
export function toTelegramParts(text, max = TELEGRAM_LIMIT - 96) {
  const parts = [];
  const mark = directionMark(text);
  let cur = { text: "", entities: [] };
  const flush = () => {
    cur.text = cur.text.replace(/\n+$/, "");
    if (cur.text.trim()) parts.push(cur);
    cur = { text: "", entities: [] };
  };
  for (const toks of digestLines(text)) {
    let lineLen = toks.reduce((n, tok) => n + tok.text.length, 0) + 2;
    if (cur.text.length + lineLen > max && cur.text) flush();
    if (lineLen > max) {
      // A single huge line: send it as plain text in slices.
      let plain = mark + toks.map((tok) => tok.text).join("");
      while (plain.length > max) {
        cur.text = plain.slice(0, max);
        flush();
        plain = plain.slice(max);
      }
      cur.text += plain + "\n";
      continue;
    }
    if (toks.length) cur.text += mark;
    for (const tok of toks) {
      const offset = cur.text.length;
      cur.text += tok.text;
      if (tok.bold) cur.entities.push({ type: "bold", offset, length: tok.text.length });
      if (tok.url) cur.entities.push({ type: "link", offset, length: tok.text.length, url: tok.url });
    }
    cur.text += "\n";
  }
  flush();
  return parts;
}

const firstLine = (s, max = 160) => {
  const line = String(s || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line;
};

// Square brackets would break the [text](url) syntax.
const safeLabel = (s) => String(s || "").replace(/[[\]]/g, (c) => (c === "[" ? "(" : ")"));

/**
 * A digest without AI: the newest messages of each channel, one line each, with links.
 * @param records  report rows
 * @param {{title?:string, range?:string, perChannel?:number, lang?:string}} opts (lang: of the digest's own words)
 */
export function localDigest(records, { title = "", range = "", perChannel = 5, lang } = {}) {
  const lines = [];
  if (title) lines.push(`**${safeLabel(title)}**`);
  if (!records.length) {
    lines.push(t("digest.none", {}, lang));
    return lines.join("\n");
  }
  // A post repeated (in the same channel or in others) is listed once, where it first appeared.
  const { kept } = collapseRepeats(records);
  const groups = new Map();
  for (const r of [...kept].sort((a, b) => b.postedAt - a.postedAt)) {
    if (!groups.has(r.channelTitle)) groups.set(r.channelTitle, []);
    groups.get(r.channelTitle).push(r);
  }
  const channels = new Set(records.map((r) => r.channelTitle)).size;
  lines.push(t("digest.count", { n: records.length, k: channels, range }, lang));
  for (const [channel, recs] of groups) {
    lines.push("", `**${safeLabel(channel)}** (${recs.length})`);
    for (const r of recs.slice(0, perChannel)) {
      const link = r.messageLink && SAFE_URL.test(r.messageLink) ? ` [${t("digest.link", {}, lang)}](${r.messageLink})` : "";
      lines.push(`• ${safeLabel(firstLine(r.text))}${link}`);
    }
    if (recs.length > perChannel) lines.push(t("digest.more", { n: recs.length - perChannel }, lang));
  }
  return lines.join("\n");
}
