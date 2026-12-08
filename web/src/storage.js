// Credentials & settings storage. Nothing here ever leaves the browser.
import { ALL_DAYS } from "./daily.js";
import { t } from "./i18n.js";
//
// - "Remember on this device": credentials + login session are encrypted with a passphrase
//   (PBKDF2-SHA256, 310k iterations -> AES-256-GCM) and stored in localStorage.
// - Otherwise they live in sessionStorage only and are gone when the tab is closed.
// - Settings (channels, keywords, options) are not secret and are stored in plain localStorage.

const VAULT_KEY = "tgscraper.vault.v1";
const TAB_KEY = "tgscraper.tab.v1";
const SETTINGS_KEY = "tgscraper.settings.v1";
const ITERATIONS = 310000;

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function safeGet(store, key) {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}
function safeSet(store, key, value) {
  try {
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
function safeRemove(store, key) {
  try {
    store.removeItem(key);
  } catch {
    /* ignore */
  }
}

async function deriveKey(passphrase, salt, iterations = ITERATIONS) {
  const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptJSON(data, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(data)));
  return JSON.stringify({ v: 1, iter: ITERATIONS, salt: b64(salt), iv: b64(iv), ct: b64(ct) });
}

export async function decryptJSON(blob, passphrase) {
  const { iter, salt, iv, ct } = JSON.parse(blob);
  const key = await deriveKey(passphrase, unb64(salt), iter);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, key, unb64(ct));
    return JSON.parse(dec.decode(pt));
  } catch {
    throw new Error(t("vault.wrong"));
  }
}

// ---------------------------------------------------------------- vault (remembered login)
export const vault = {
  exists: () => !!safeGet(localStorage, VAULT_KEY),
  async save(data, passphrase) {
    safeSet(localStorage, VAULT_KEY, await encryptJSON(data, passphrase));
  },
  async open(passphrase) {
    const blob = safeGet(localStorage, VAULT_KEY);
    if (!blob) throw new Error(t("vault.empty"));
    return decryptJSON(blob, passphrase);
  },
  clear: () => safeRemove(localStorage, VAULT_KEY),
};

// ---------------------------------------------------------------- this-tab-only login
export const tabLogin = {
  load() {
    try {
      return JSON.parse(safeGet(sessionStorage, TAB_KEY) || "null");
    } catch {
      return null;
    }
  },
  save: (data) => safeSet(sessionStorage, TAB_KEY, JSON.stringify(data)),
  clear: () => safeRemove(sessionStorage, TAB_KEY),
};

// ---------------------------------------------------------------- settings
export const DEFAULT_SETTINGS = {
  channels: [],
  labels: {},
  keywords: [],
  excludes: [], // messages with any of these words are left out
  options: { match: "any", caseSensitive: false, wholeWord: false, searchInLinks: true, skipForwarded: false },
  mode: "both",
  pollSeconds: 30,
  notify: { live: false },
  view: { sort: "new", hideRepeats: false, time: "", exportScope: "all", showMessages: false },
  report: { period: "since", from: "", to: "" }, // the period of a report made with "Make report"
  ai: { lang: "he", length: "medium", style: "topics", speed: "balanced", provider: "", geminiModel: "", geminiResolved: "" },
  daily: {
    enabled: false, times: ["08:00"], days: ALL_DAYS, style: "topics", length: "medium",
    ai: true, send: true, target: "", targetTitle: "", excel: false, notify: false, enabledAt: null,
  },
};

const list = (v, fallback) => (Array.isArray(v) ? v : fallback);

/** Saved settings merged over the defaults (older saved versions keep working). */
export function mergeSettings(saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  const d = structuredClone(DEFAULT_SETTINGS);
  const daily = { ...d.daily, ...(s.daily || {}) };
  // Before several report times were possible, there was a single "time".
  if (!Array.isArray(s.daily?.times) && typeof s.daily?.time === "string") daily.times = [s.daily.time];
  delete daily.time;
  daily.times = list(daily.times, d.daily.times).filter((x) => /^\d{1,2}:\d{2}$/.test(x));
  if (!daily.times.length) daily.times = [...d.daily.times];
  daily.days = list(daily.days, ALL_DAYS).filter((x) => ALL_DAYS.includes(x));
  if (!daily.days.length) daily.days = [...ALL_DAYS];
  return {
    ...d,
    ...s,
    channels: list(s.channels, d.channels),
    keywords: list(s.keywords, d.keywords),
    excludes: list(s.excludes, d.excludes),
    options: { ...d.options, ...(s.options || {}) },
    notify: { ...d.notify, ...(s.notify || {}) },
    view: { ...d.view, ...(s.view || {}) },
    ai: { ...d.ai, ...(s.ai || {}) },
    report: { ...d.report, ...(s.report || {}) },
    daily,
  };
}

export const settingsStore = {
  load() {
    try {
      return mergeSettings(JSON.parse(safeGet(localStorage, SETTINGS_KEY) || "{}"));
    } catch {
      return mergeSettings({});
    }
  },
  save: (s) => safeSet(localStorage, SETTINGS_KEY, JSON.stringify(s)),
};

// ---------------------------------------------------------------- credentials file
export function validateCredentials({ apiId, apiHash, phone }) {
  const problems = [];
  if (!/^\d{3,12}$/.test(String(apiId || "").trim())) problems.push(t("cred.errApiId"));
  if (!/^[0-9a-f]{32}$/i.test(String(apiHash || "").trim())) problems.push(t("cred.errApiHash"));
  const p = normalizePhone(phone);
  if (!/^\+?\d{7,15}$/.test(p)) problems.push(t("cred.errPhone"));
  return problems;
}

export const normalizePhone = (p) => String(p || "").replace(/[\s\-().]/g, "");

/** Parse credentials.ini (same file the Python version uses) or a JSON file. */
export function parseCredentialsFile(text) {
  const t = String(text || "").trim();
  if (t.startsWith("{")) {
    const j = JSON.parse(t);
    return { apiId: String(j.api_id ?? j.apiId ?? ""), apiHash: String(j.api_hash ?? j.apiHash ?? ""), phone: String(j.phone ?? "") };
  }
  const out = {};
  for (const raw of t.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";") || line.startsWith("[")) continue;
    const m = line.match(/^([A-Za-z_]+)\s*[=:]\s*(.*)$/);
    if (m) out[m[1].toLowerCase()] = m[2].trim();
  }
  return { apiId: out.api_id || "", apiHash: out.api_hash || "", phone: out.phone || "" };
}

export function credentialsFileText({ apiId, apiHash, phone }) {
  return [
    "# Telegram API credentials - KEEP THIS FILE PRIVATE. Do not share or commit it.",
    "# Works with both the web app (Load credentials file) and the Python scraper.",
    "[telegram]",
    `api_id = ${String(apiId).trim()}`,
    `api_hash = ${String(apiHash).trim()}`,
    `phone = ${normalizePhone(phone)}`,
    "session_name = telegram_scraper",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- daily report state
const DAILY_KEY = "tgscraper.daily.v1";
export const dailyStore = {
  load() {
    try {
      return JSON.parse(safeGet(localStorage, DAILY_KEY) || "{}") || {};
    } catch {
      return {};
    }
  },
  save: (d) => safeSet(localStorage, DAILY_KEY, JSON.stringify(d)),
  clear: () => safeRemove(localStorage, DAILY_KEY),
};

// ---------------------------------------------------------------- summary history
// The last summaries and daily reports, on this device only (cleared on log out).
const HISTORY_KEY = "tgscraper.history.v1";
export const HISTORY_MAX = 20;
export const historyStore = {
  load() {
    try {
      const a = JSON.parse(safeGet(localStorage, HISTORY_KEY) || "[]");
      return Array.isArray(a) ? a.filter((x) => x && typeof x.text === "string") : [];
    } catch {
      return [];
    }
  },
  save: (items) => safeSet(localStorage, HISTORY_KEY, JSON.stringify(items.slice(0, HISTORY_MAX))),
  clear: () => safeRemove(localStorage, HISTORY_KEY),
};
