// Pure message-processing logic (no network, no DOM) - mirrors tg_scraper/messages.py.

import { t } from "./i18n.js";

// Letters, combining marks (niqqud), digits and underscore count as "inside a word".
const WORD_CHAR = "[\\p{L}\\p{M}\\p{N}_]";

// ---------------------------------------------------------------- Hebrew helpers
// Niqqud and cantillation marks (not the maqaf/sof-pasuq punctuation in the same block).
const MARKS_CLASS = "[\\u0591-\\u05BD\\u05BF\\u05C1\\u05C2\\u05C4\\u05C5\\u05C7]";
const MARKS_RE = new RegExp(MARKS_CLASS, "gu");
const HEB_LETTER = /[\u05D0-\u05EA]/u;
// Gershayim (צה"ל / צה״ל / צה''ל) and geresh (ג'ירפה / ג׳ירפה) are typed many ways.
const DOUBLE_QUOTES = "\"\u05F4\u201C\u201D";
const SINGLE_QUOTES = "'\u05F3\u2018\u2019";
const DQ = `(?:[${DOUBLE_QUOTES}]|['\u05F3]{2})`;
const SQ = `[${SINGLE_QUOTES}]`;
// One-letter prefixes that attach to Hebrew words: ו ה ב כ ל מ ש (e.g. "והביטקוין").
const HEB_PREFIX = `(?:[\u05D5\u05D4\u05D1\u05DB\u05DC\u05DE\u05E9]${MARKS_CLASS}*){0,3}`;

export const stripNiqqud = (s) => String(s ?? "").replace(MARKS_RE, "");

/** Normalize text for simple searching: no niqqud, one kind of quote, lower case. */
export function normalizeText(s) {
  return stripNiqqud(s)
    .replace(/[\u05F4\u201C\u201D]|['\u05F3]{2}/g, '"')
    .replace(/[\u05F3\u2018\u2019]/g, "'")
    .toLowerCase();
}

/** Regex source for one keyword: tolerant of niqqud and quote styles, optional Hebrew prefixes. */
export function keywordSource(keyword, { wholeWord = false } = {}) {
  const kw = stripNiqqud(keyword).replace(/['\u05F3]{2}/g, '"');
  let body = "";
  for (const ch of kw) {
    if (DOUBLE_QUOTES.includes(ch)) body += DQ;
    else if (SINGLE_QUOTES.includes(ch)) body += SQ;
    else body += escapeRegExp(ch) + (HEB_LETTER.test(ch) ? `${MARKS_CLASS}*` : "");
  }
  if (wholeWord) {
    const prefix = HEB_LETTER.test(kw[0] || "") ? HEB_PREFIX : "";
    body = `(?<!${WORD_CHAR})${prefix}${body}(?!${WORD_CHAR})`;
  }
  return body;
}

export function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const cleanList = (words) => [...new Set((words || []).map((k) => String(k).trim()).filter(Boolean))];

/**
 * Keyword filter. No keywords = every message matches (returns []).
 * exclude: messages containing any of these words are left out, whatever the keywords say.
 * skipForwarded: leave out messages forwarded from elsewhere.
 */
export class KeywordMatcher {
  constructor(keywords = [], { caseSensitive = false, wholeWord = false, match = "any", searchInLinks = true, exclude = [], skipForwarded = false } = {}) {
    this.keywords = cleanList(keywords);
    this.excludes = cleanList(exclude);
    this.match = match === "all" ? "all" : "any";
    this.searchInLinks = searchInLinks;
    this.skipForwarded = !!skipForwarded;
    const flags = "u" + (caseSensitive ? "" : "i");
    this.patterns = this.keywords.map((kw) => [kw, new RegExp(keywordSource(kw, { wholeWord }), flags)]);
    this.excludePatterns = this.excludes.map((kw) => new RegExp(keywordSource(kw, { wholeWord }), flags));
    // Used by the UI to highlight matches inside message text.
    this.highlighter = this.patterns.length
      ? new RegExp(this.patterns.map(([, re]) => `(?:${re.source})`).join("|"), "g" + flags)
      : null;
  }

  get active() {
    return this.patterns.length > 0;
  }

  /** @returns {string[] | null} matched keywords, or null when the message is excluded */
  test(text) {
    const s = text || "";
    if (this.excludePatterns.some((re) => re.test(s))) return null;
    if (!this.patterns.length) return [];
    const found = this.patterns.filter(([, re]) => re.test(s)).map(([kw]) => kw);
    if (this.match === "all") return found.length === this.patterns.length ? found : null;
    return found.length ? found : null;
  }
}

// ---------------------------------------------------------------- links
const URL_RE = /\b(?:https?:\/\/|www\.|t\.me\/)[^\s<>"'\][)(]+/giu;
const TRAILING_PUNCT = /[.,;:!?…»”’]+$/u;

export function cleanUrl(url) {
  let u = String(url || "").trim().replace(TRAILING_PUNCT, "");
  if (u && !/^[a-z][a-z0-9+.-]*:/i.test(u)) u = "https://" + u;
  return u;
}

const kind = (obj) => obj?.className || obj?.constructor?.name || "";

/** All URLs in a message: inline links, hidden (text) links, link previews and URL buttons. */
export function extractLinks(msg) {
  const links = [];
  const add = (u) => {
    const c = u ? cleanUrl(u) : "";
    if (c && !links.includes(c)) links.push(c);
  };
  const text = msg.message || "";
  for (const ent of msg.entities || []) {
    const k = kind(ent);
    // Telegram offsets are UTF-16 code units, which is exactly how JS strings index.
    if (k === "MessageEntityTextUrl") add(ent.url);
    else if (k === "MessageEntityUrl") add(text.slice(ent.offset, ent.offset + ent.length));
  }
  for (const m of text.matchAll(URL_RE)) add(m[0]);

  const media = msg.media;
  if (kind(media) === "MessageMediaWebPage" && kind(media.webpage) === "WebPage") add(media.webpage.url);

  for (const row of msg.replyMarkup?.rows || []) {
    for (const button of row.buttons || []) {
      // Older API layers: KeyboardButtonUrl{url}; newer: KeyboardButton{type: InlineButtonTypeUrl{url}}
      const url = typeof button.url === "string" ? button.url : button.type?.url;
      if (typeof url === "string") add(url);
    }
  }
  return links;
}

// ---------------------------------------------------------------- channels
export function entityUsername(entity) {
  if (!entity) return "";
  if (entity.username) return entity.username;
  for (const u of entity.usernames || []) if (u.active && u.username) return u.username;
  return "";
}

export function displayName(entity) {
  if (!entity) return "";
  if (entity.title) return entity.title;
  return [entity.firstName, entity.lastName].filter(Boolean).join(" ");
}

export function nameWithUsername(entity) {
  if (!entity) return "";
  const name = displayName(entity);
  const u = entityUsername(entity);
  if (u) return name ? `${name} (@${u})` : `@${u}`;
  return name;
}

/** Direct t.me link. Private channels use the t.me/c/ form (opens for members only). */
export function messageLink(entity, messageId) {
  const u = entityUsername(entity);
  if (u) return `https://t.me/${u}/${messageId}`;
  if (kind(entity) === "Channel") return `https://t.me/c/${String(entity.id)}/${messageId}`;
  return "";
}

export function channelSource(channel) {
  return channel.username ? `https://t.me/${channel.username}` : t("core.privateSource", { id: channel.peerId });
}

/**
 * Parse what the user typed into a channel reference.
 * @returns {{type:'username', value:string} | {type:'id', value:string} | {type:'invalid'}}
 */
export function parseChannelRef(ref) {
  const s = String(ref || "").trim();
  let m = s.match(/^(?:https?:\/\/)?t\.me\/c\/(\d+)(?:\/\d+)?\/?$/i);
  if (m) return { type: "id", value: `-100${m[1]}` };
  if (/^-?\d+$/.test(s)) return { type: "id", value: s };
  m = s.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z0-9_]{4,})(?:\/\d+)?\/?$/i);
  if (m) return { type: "username", value: m[1] };
  m = s.match(/^@?([A-Za-z][A-Za-z0-9_]{3,})$/);
  if (m) return { type: "username", value: m[1] };
  return { type: "invalid" };
}

// ---------------------------------------------------------------- records
function senderName(msg, channel) {
  if (msg.postAuthor) return msg.postAuthor;
  let sender;
  try {
    sender = msg.sender;
  } catch {
    sender = undefined;
  }
  if (sender && String(sender.id) !== String(channel.entity?.id)) return nameWithUsername(sender);
  return channel.title;
}

function forwardedFrom(msg) {
  if (!msg.fwdFrom) return "";
  for (const attr of ["chat", "sender"]) {
    let ent;
    try {
      ent = msg.forward?.[attr];
    } catch {
      ent = undefined;
    }
    if (ent) return nameWithUsername(ent);
  }
  return msg.fwdFrom.fromName || msg.fwdFrom.postAuthor || t("core.hiddenSource");
}

/** Convert a Telegram message into a report row, or null when it should be skipped. */
export function buildRecord(msg, channel, matcher, collectedVia) {
  if (msg.action) return null; // service messages (joins, pins, ...)
  if (matcher.skipForwarded && msg.fwdFrom) return null;
  const text = msg.message || "";
  if (!text.trim()) return null; // text & links only: skip pure media without a caption
  const links = extractLinks(msg);
  const haystack = matcher.searchInLinks && links.length ? `${text}\n${links.join("\n")}` : text;
  const matched = matcher.test(haystack);
  if (matched === null) return null;
  return {
    key: `${channel.peerId}:${msg.id}`,
    channelTitle: channel.title,
    channelUsername: channel.username ? `@${channel.username}` : "",
    channelId: channel.peerId,
    messageId: msg.id,
    postedAt: new Date(msg.date * 1000),
    sender: senderName(msg, channel),
    forwardedFrom: forwardedFrom(msg),
    text,
    links,
    matchedKeywords: matched,
    messageLink: messageLink(channel.entity, msg.id),
    source: channelSource(channel),
    collectedVia,
  };
}

// ---------------------------------------------------------------- repeats
/**
 * The same key for reposts of the same text in different channels (or the same channel):
 * links, punctuation, niqqud, quote styles, case and spacing are ignored. Short texts get no
 * key, so one-word posts are never treated as repeats.
 */
export function repeatKey(text) {
  const s = normalizeText(text).replace(URL_RE, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return s.length >= 12 ? s : "";
}

/**
 * Keep the first post of each repeated text.
 * @returns {{kept: object[], repeats: Map<object, object[]>}} kept keeps the input order;
 *          repeats maps each kept record to its later copies (oldest first)
 */
export function collapseRepeats(records, keyOf = (r) => repeatKey(r.text)) {
  const first = new Map();
  const repeats = new Map();
  for (const r of [...records].sort((a, b) => a.postedAt - b.postedAt || String(a.key).localeCompare(String(b.key)))) {
    const k = keyOf(r);
    if (!k) continue;
    if (first.has(k)) repeats.get(first.get(k)).push(r);
    else {
      first.set(k, r);
      repeats.set(r, []);
    }
  }
  const dropped = new Set([...repeats.values()].flat());
  return { kept: records.filter((r) => !dropped.has(r)), repeats };
}
