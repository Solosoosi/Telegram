import "./style.css";
import {
  AICancelled, buildPrompt, GEMINI_DEFAULT_MODEL, listGeminiModels, pickGeminiModel,
  providerLabel, summarize,
} from "./ai.js";
import { Collector, humanError } from "./collector.js";
import { collapseRepeats, KeywordMatcher, normalizeText, parseChannelRef, repeatKey } from "./core.js";
import { ALL_DAYS, isDue, MAX_TIMES, nextReportAt, normTime, reportWindow, scheduleOf } from "./daily.js";
import { DemoService } from "./demo.js";
import { digestLines, localDigest, textDirection, toPlain, toTelegramParts } from "./digest.js";
import { downloadWorkbook, reportFileName, timeZoneLabel } from "./excel.js";
import { applyStatic, getLang, locale, setLang, t } from "./i18n.js";
import {
  credentialsFileText, dailyStore, HISTORY_MAX, historyStore, normalizePhone, parseCredentialsFile, settingsStore, tabLogin,
  validateCredentials, vault,
} from "./storage.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const SAFE_URL = /^https?:\/\//i;
const PAGE = 100;
const DAILY_TICK_MS = 30_000;
const DAILY_RETRY_MS = 15 * 60_000;
const SENT_AFTER_MS = 4_000; // "sending" becomes "reading and thinking" after this
const SLOW_MS = 45_000; // "taking longer than usual" after this long without an answer
const TIME_FILTERS = { "1h": 3600e3, "6h": 6 * 3600e3, "24h": 24 * 3600e3 };
const NOTIFY_EVERY_MS = 5_000; // new live messages are announced together

const state = {
  service: null,
  demo: false,
  settings: settingsStore.load(),
  collector: null,
  running: false,
  records: [],
  newKeys: new Set(),
  selected: new Set(),
  channels: new Map(),
  run: null,
  exported: 0,
  visible: PAGE,
  dialogs: null,
  login: null, // credentials + session of this login (to re-save when the AI key changes)
  passphrase: null, // only when "Remember me" is used, to re-encrypt the saved login
  keys: { anthropic: "", gemini: "" }, // AI keys, stored with the login (never in plain settings)
  aiBusy: false,
  aiAbort: null,
  summary: null, // {text, source:'manual'|'daily', notice, meta}
  dailyRunning: false,
  dailyProgress: null, // {step:'collect'|'ai'|'send', startedAt, n?, ai?, inCard?} while a report is made
  dailyAbort: null,
  reportCollector: null, // collecting the messages of a report (stopped by "Cancel")
  dailyMem: {}, // demo mode keeps the daily-report state in memory
  dailyTimer: null,
  history: [], // previous summaries and reports (demo: memory only)
  pickerMode: "channels", // or "target": choosing where summaries are sent
};

// ================================================================ helpers
function toast(msg, kind = "info", ms = 4500) {
  const tEl = el("div", `toast ${kind}`, msg);
  tEl.dir = "auto";
  const box = $("#toasts");
  box.append(tEl);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => tEl.remove(), ms);
}

let dateFmt;
let numFmt;
function refreshFormats() {
  dateFmt = new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" });
  numFmt = new Intl.NumberFormat(locale());
}
const fmtDate = (d) => dateFmt.format(d);
const fmtNum = (n) => numFmt.format(n);
const fmtRange = (a, b) => t("range", { a: fmtDate(a), b: fmtDate(b) });
/** The language a report is written in ("auto" = the language of the app). */
const reportLang = () => (["he", "en"].includes(state.settings.ai.lang) ? state.settings.ai.lang : getLang());
/** A date range in a report's own language (the app may be in the other one). */
function fmtRangeIn(lang, a, b) {
  const f = new Intl.DateTimeFormat(locale(lang), { dateStyle: "medium", timeStyle: "short" });
  return t("range", { a: f.format(a), b: f.format(b) }, lang);
}
const fmtDateIn = (lang, d) => new Intl.DateTimeFormat(locale(lang), { dateStyle: "medium", timeStyle: "short" }).format(d);
/** 83000 -> "1:23" */
const fmtClock = (ms) => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
};
/** Change text only when it differs (keeps screen readers and selection calm during live updates). */
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

function hue(str) {
  let h = 0;
  for (const ch of String(str)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}
function avatar(title) {
  const a = el("span", "avatar", ([...String(title || "?").trim()][0] || "?").toUpperCase());
  a.style.background = `hsl(${hue(title)} 55% 50%)`;
  a.setAttribute("aria-hidden", "true");
  return a;
}

function toLocalInput(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fromLocalInput(v) {
  const d = v ? new Date(v) : null;
  return d && !isNaN(d) ? d : null;
}

function download(name, text, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch {
    toast(t("res.copyFailed"), "warn");
  }
}

// ================================================================ theme & language
const THEME_KEY = "tgscraper.theme";
function initTheme() {
  try {
    const th = localStorage.getItem(THEME_KEY);
    if (th) document.documentElement.dataset.theme = th;
  } catch {
    /* ignore */
  }
  $("#theme-btn").addEventListener("click", () => {
    const cur = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* ignore */
    }
  });
}

function applyLanguage() {
  applyStatic();
  refreshFormats();
  for (const b of $$(".reveal-btn")) {
    b.textContent = t(document.getElementById(b.dataset.reveal)?.type === "password" ? "cred.show" : "cred.hide");
  }
  if (!state.service) return;
  renderTopbar();
  renderSetup();
  renderDaily();
  renderAll();
  renderSummary();
  renderPicker();
  renderHistory();
  setRunning(state.running);
}

function initLanguage() {
  $("#lang-btn").addEventListener("click", () => {
    setLang(getLang() === "he" ? "en" : "he");
    applyLanguage();
  });
}

// ================================================================ auth
let pending = null;
let authError = "";
let cancelled = false;

function showStep(name) {
  for (const s of $$(".auth-step")) s.hidden = s.dataset.step !== name;
  const step = $(`.auth-step[data-step="${name}"]`);
  const input = step && $("input:not([type=checkbox]):not([type=file])", step);
  if (input && !matchMedia("(pointer: coarse)").matches) setTimeout(() => input.focus(), 30);
}
function formError(step, msg) {
  const box = $(`.auth-step[data-step="${step}"] .form-error`);
  if (!box) return;
  box.textContent = msg || "";
  box.hidden = !msg;
}
function busy(key) {
  $("#busy-text").textContent = t(key);
  showStep("busy");
}
function waitFor(step) {
  return new Promise((resolve) => {
    pending = { step, resolve };
    showStep(step);
    formError(step, authError);
    authError = "";
  });
}

function readCredForm() {
  return { apiId: $("#api-id").value.trim(), apiHash: $("#api-hash").value.trim(), phone: normalizePhone($("#phone").value) };
}
function fillCredForm(c) {
  if (!c) return;
  $("#api-id").value = c.apiId || "";
  $("#api-hash").value = c.apiHash || "";
  $("#phone").value = c.phone || "";
}

async function login(creds, { passphrase = null, returnStep = "credentials" } = {}) {
  cancelled = false;
  authError = "";
  busy("busy.loading");
  let svc;
  try {
    const { TelegramService } = await import("./telegram.js");
    svc = new TelegramService({ apiId: creds.apiId, apiHash: creds.apiHash, session: creds.session || "" });
    busy("busy.connecting");
    const authorized = await svc.connect();
    if (!authorized) {
      busy("busy.sending");
      await svc.signIn({
        phone: creds.phone,
        askCode: (viaApp) => {
          $("#code").value = "";
          $("#code-hint").textContent = t(viaApp ? "code.hintApp" : "code.hintSms");
          return waitFor("code").then((v) => (busy("busy.code"), v));
        },
        askPassword: (hint) => {
          $("#password").value = "";
          $("#password-hint").textContent = hint ? t("pw.hintWith", { hint }) : t("pw.hint");
          return waitFor("password").then((v) => (busy("busy.password"), v));
        },
        onError: (msg) => (authError = msg),
        isCancelled: () => cancelled,
      });
    }
    const data = { apiId: creds.apiId, apiHash: creds.apiHash, phone: creds.phone, session: svc.sessionString };
    if (creds.aiKey) data.aiKey = creds.aiKey;
    if (creds.geminiKey) data.geminiKey = creds.geminiKey;
    if (passphrase) await vault.save(data, passphrase);
    tabLogin.save(data);
    state.login = data;
    state.passphrase = passphrase;
    await enterApp(svc, false);
  } catch (err) {
    if (svc) await svc.disconnect();
    const msg = authError || humanError(err);
    authError = "";
    fillCredForm(creds);
    showStep(returnStep);
    if (!cancelled) formError(returnStep, msg);
  }
}

function initAuth() {
  $("#remember").addEventListener("change", (e) => {
    $("#remember-fields").hidden = !e.target.checked;
  });
  $$(".reveal-btn").forEach((b) =>
    b.addEventListener("click", () => {
      const input = document.getElementById(b.dataset.reveal);
      input.type = input.type === "password" ? "text" : "password";
      b.textContent = t(input.type === "password" ? "cred.show" : "cred.hide");
    }),
  );

  $("#cred-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 64 * 1024) return formError("credentials", t("cred.fileTooLarge"));
    try {
      const c = parseCredentialsFile(await file.text());
      fillCredForm(c);
      const problems = validateCredentials(c);
      formError("credentials", problems.length ? t("cred.fileProblems", { name: file.name, problems: problems.join(" ") }) : "");
      if (!problems.length) toast(t("cred.fileLoaded", { name: file.name }));
    } catch {
      formError("credentials", t("cred.fileBad"));
    }
  });

  $("#cred-save-file").addEventListener("click", () => {
    const c = readCredForm();
    const problems = validateCredentials(c);
    if (problems.length) return formError("credentials", problems.join(" "));
    formError("credentials", "");
    download("credentials.ini", credentialsFileText(c));
    toast(t("cred.fileSaved"));
  });

  $("#cred-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const c = readCredForm();
    const problems = validateCredentials(c);
    let passphrase = null;
    if ($("#remember").checked) {
      const p1 = $("#pass1").value;
      if (p1.length < 6) problems.push(t("cred.errPassShort"));
      else if (p1 !== $("#pass2").value) problems.push(t("cred.errPassMatch"));
      passphrase = p1;
    }
    if (problems.length) return formError("credentials", problems.join(" "));
    formError("credentials", "");
    login(c, { passphrase });
  });

  for (const step of ["code", "password"]) {
    $(`#${step}-form`).addEventListener("submit", (e) => {
      e.preventDefault();
      const v = $(`#${step}`).value.trim();
      if (!v || pending?.step !== step) return;
      const p = pending;
      pending = null;
      p.resolve(v);
    });
  }
  $$(".auth-cancel").forEach((b) =>
    b.addEventListener("click", () => {
      cancelled = true;
      if (pending) {
        const p = pending;
        pending = null;
        p.resolve("");
      }
      showStep("credentials");
    }),
  );

  $("#unlock-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pass = $("#unlock-pass").value;
    try {
      busy("busy.unlocking");
      const data = await vault.open(pass);
      $("#unlock-pass").value = "";
      await login(data, { passphrase: pass, returnStep: data.session ? "unlock" : "credentials" });
    } catch (err) {
      showStep("unlock");
      formError("unlock", err.message);
    }
  });
  $("#forget-btn").addEventListener("click", () => {
    if (!confirm(t("unlock.forgetConfirm"))) return;
    vault.clear();
    tabLogin.clear();
    showStep("credentials");
  });

  $("#demo-btn").addEventListener("click", () => startDemo());
}

function startDemo() {
  state.demo = true;
  state.settings = {
    ...settingsStore.load(),
    channels: ["@marketpulse_demo", "@techbriefing_demo", "-1001003"],
    labels: { "-1001003": "Team Updates (private)" },
    keywords: ["bitcoin", "security", "outage"],
    excludes: [],
    mode: "both",
  };
  state.settings.daily = { ...state.settings.daily, enabled: false, target: "", targetTitle: "" };
  enterApp(new DemoService({ liveEveryMs: 4000 }), true);
}

let meName = "";
function renderTopbar() {
  $("#account-pill").textContent = state.demo ? t("top.demoAccount") : meName;
  $("#logout-btn").textContent = t(state.demo ? "top.exitDemo" : "top.logout");
}

async function enterApp(svc, demo) {
  state.service = svc;
  state.demo = demo;
  state.keys = demo ? { anthropic: "", gemini: "" } : { anthropic: state.login?.aiKey || "", gemini: state.login?.geminiKey || "" };
  state.history = demo ? [] : historyStore.load();
  try {
    meName = (await svc.me()).name;
  } catch {
    meName = "";
  }
  renderTopbar();
  $("#account-pill").hidden = false;
  $("#demo-badge").hidden = !demo;
  $("#logout-btn").hidden = false;
  $("#ai-settings-btn").hidden = false;
  $("#auth-view").hidden = true;
  $("#app-view").hidden = false;
  renderSetup();
  setDefaultDates();
  renderAll();
  renderDaily();
  clearInterval(state.dailyTimer);
  state.dailyTimer = setInterval(dailyTick, DAILY_TICK_MS);
  setTimeout(dailyTick, 1500); // catch up on a missed report
}

async function logout() {
  if (state.running && !confirm(t("logout.running"))) return;
  if (!state.demo && !confirm(t("logout.confirm"))) return;
  state.collector?.stop();
  state.aiAbort?.abort();
  state.dailyAbort?.abort();
  clearInterval(state.dailyTimer);
  const svc = state.service;
  state.service = null;
  try {
    await svc?.logout();
  } catch {
    /* ignore */
  }
  if (!state.demo) {
    vault.clear();
    tabLogin.clear();
    historyStore.clear(); // saved summaries contain message text
    dailyStore.clear();
  }
  location.hash = "";
  location.reload();
}

// ================================================================ setup panel
function saveSettings() {
  if (!state.demo) settingsStore.save(state.settings);
}

function chip(label, title, onRemove, cls = "") {
  const c = el("span", `chip ${cls}`);
  const l = el("span", "chip-label", label);
  l.dir = "auto";
  if (title) c.title = title;
  const x = el("button", "", "✕");
  x.type = "button";
  x.setAttribute("aria-label", t("setup.remove", { name: label }));
  x.addEventListener("click", onRemove);
  c.append(l, x);
  return c;
}

function renderSetup() {
  const s = state.settings;
  const chans = $("#channel-chips");
  chans.replaceChildren(
    ...s.channels.map((ref) =>
      chip(s.labels?.[ref] || ref, ref, () => {
        s.channels = s.channels.filter((r) => r !== ref);
        saveSettings();
        renderSetup();
        renderPicker();
      }),
    ),
  );
  if (!s.channels.length) chans.append(el("span", "muted small", t("setup.noChannels")));

  $("#keyword-chips").replaceChildren(
    ...s.keywords.map((kw) =>
      chip(kw, null, () => {
        s.keywords = s.keywords.filter((k) => k !== kw);
        saveSettings();
        renderSetup();
      }, "chip-kw"),
    ),
  );
  $("#exclude-chips").replaceChildren(
    ...s.excludes.map((w) =>
      chip(w, null, () => {
        s.excludes = s.excludes.filter((x) => x !== w);
        saveSettings();
        renderSetup();
      }, "chip-ex"),
    ),
  );
  let hint = s.keywords.length ? t(s.options.match === "all" ? "setup.hintAll" : "setup.hintAny") : t("setup.hintNone");
  if (s.options.wholeWord && s.keywords.some((k) => /[א-ת]/.test(k))) hint += " " + t("setup.hintHebrew");
  $("#keyword-hint").textContent = hint;
  for (const b of $$("[data-match]")) b.setAttribute("aria-checked", String(b.dataset.match === s.options.match));
  for (const b of $$("[data-mode]")) b.setAttribute("aria-checked", String(b.dataset.mode === s.mode));
  $("#opt-case").checked = s.options.caseSensitive;
  $("#opt-word").checked = s.options.wholeWord;
  $("#opt-links").checked = s.options.searchInLinks;
  $("#opt-fwd").checked = !!s.options.skipForwarded;
  $("#notify-live-row").hidden = s.mode === "history" || !canNotify();
  $("#notify-live").checked = !!s.notify?.live && notifyAllowed();
  $("#tz-label").textContent = timeZoneLabel();
  updateModeHint();
  renderAIControls(); // the report card shows how many channels and keywords it uses
}

function updateModeHint() {
  const end = fromLocalInput($("#end").value);
  const future = end && end.getTime() > Date.now();
  const until = end ? fmtDate(end) : t("mode.endDate");
  const hint = $("#mode-hint");
  hint.style.color = "";
  switch (state.settings.mode) {
    case "history":
      hint.textContent = t("mode.hintHistory");
      break;
    case "live":
      hint.textContent = future ? t("mode.hintLive", { until }) : t("mode.hintLiveNeedsFuture");
      if (!future) hint.style.color = "var(--danger)";
      break;
    default:
      hint.textContent = future ? t("mode.hintBoth", { until }) : t("mode.hintBothPast");
  }
}

function setDefaultDates() {
  const now = new Date();
  $("#start").value = toLocalInput(new Date(now.getTime() - 7 * 86400000));
  const eod = new Date(now);
  eod.setHours(23, 59, 0, 0);
  $("#end").value = toLocalInput(state.settings.mode === "history" ? now : eod);
  updateModeHint();
}

function applyPreset(target, preset) {
  const now = new Date();
  let d = new Date(now);
  const m = preset.match(/^([+-])(\d+)([hd])$/);
  if (m) {
    const ms = Number(m[2]) * (m[3] === "h" ? 3600000 : 86400000);
    d = new Date(now.getTime() + (m[1] === "+" ? ms : -ms));
  } else if (preset === "eod") {
    d.setHours(23, 59, 0, 0);
  }
  $(`#${target}`).value = toLocalInput(d);
  updateModeHint();
}

function addChannels(text) {
  const s = state.settings;
  const bad = [];
  for (const part of text.split(/[\s,]+/).filter(Boolean)) {
    const p = parseChannelRef(part);
    if (p.type === "invalid") {
      bad.push(part);
      continue;
    }
    const ref = p.type === "username" ? `@${p.value}` : p.value;
    if (!s.channels.some((r) => r.toLowerCase() === ref.toLowerCase())) s.channels.push(ref);
  }
  saveSettings();
  renderSetup();
  if (bad.length) toast(t("setup.badChannel", { list: bad.join(", ") }), "warn");
  return !bad.length;
}

function initSetup() {
  $("#channel-add").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#channel-input");
    if (input.value.trim() && addChannels(input.value)) input.value = "";
  });
  for (const [form, key] of [["keyword", "keywords"], ["exclude", "excludes"]]) {
    $(`#${form}-add`).addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $(`#${form}-input`);
      const list = state.settings[key];
      for (const w of input.value.split(/[,\n]+/).map((k) => k.trim()).filter(Boolean)) {
        if (!list.includes(w)) list.push(w);
      }
      input.value = "";
      saveSettings();
      renderSetup();
    });
  }
  for (const b of $$("[data-match]")) {
    b.addEventListener("click", () => {
      state.settings.options.match = b.dataset.match;
      saveSettings();
      renderSetup();
    });
  }
  for (const b of $$("[data-mode]")) {
    b.addEventListener("click", () => {
      state.settings.mode = b.dataset.mode;
      saveSettings();
      renderSetup();
    });
  }
  const opt = { "#opt-case": "caseSensitive", "#opt-word": "wholeWord", "#opt-links": "searchInLinks", "#opt-fwd": "skipForwarded" };
  for (const [sel, key] of Object.entries(opt)) {
    $(sel).addEventListener("change", (e) => {
      state.settings.options[key] = e.target.checked;
      saveSettings();
      renderSetup();
    });
  }
  for (const group of $$(".presets")) {
    for (const b of $$("button", group)) b.addEventListener("click", () => applyPreset(group.dataset.target, b.dataset.preset));
  }
  $("#notify-live").addEventListener("change", async (e) => {
    const on = e.target.checked && (await allowNotifications());
    e.target.checked = on;
    state.settings.notify = { ...state.settings.notify, live: on };
    saveSettings();
  });
  $("#start").addEventListener("input", updateModeHint);
  $("#end").addEventListener("input", updateModeHint);
  $("#run-btn").addEventListener("click", startRun);
  $("#stop-btn").addEventListener("click", () => {
    state.collector?.stop();
    state.stopping = true;
    setRunning(true);
  });
  $("#logout-btn").addEventListener("click", logout);
  $("#browse-btn").addEventListener("click", () => openPicker("channels"));
}

function setRunning(running) {
  state.running = running;
  for (const e of $$(".setup input, .setup button, .setup select")) e.disabled = running;
  if (!running) state.stopping = false;
  $("#run-btn").hidden = running;
  $("#stop-btn").hidden = !running;
  $("#stop-btn").disabled = !!state.stopping;
  $("#stop-btn").textContent = t(state.stopping ? "run.stopping" : "run.stop");
  renderDaily();
}

function setupError(msg) {
  const box = $("#setup-error");
  box.textContent = msg || "";
  box.hidden = !msg;
}

// ================================================================ run
/** Start a fresh set of collected messages (what the messages panel shows). */
function newRecords(run) {
  state.records = [];
  state.newKeys.clear();
  state.selected.clear();
  state.channels.clear();
  state.exported = 0;
  state.visible = PAGE;
  state.run = { failed: [], ...run };
  state.run.highlighter = new KeywordMatcher(state.run.keywords, state.run.options).highlighter;
  $("#run-panel").hidden = false;
}

/** Collector callbacks that fill the messages panel as messages arrive. */
function collectHandlers(run) {
  const mine = () => state.run === run; // a newer run replaced this one
  return {
    onStatus: (st) => {
      if (!mine()) return;
      run.phase = st.phase;
      run.until = st.until;
      scheduleRender();
    },
    onChannel: (ch) => {
      if (!mine()) return;
      state.channels.set(ch.peerId || `ref:${ch.ref}`, { ...ch });
      scheduleRender();
    },
    onRecord: (rec) => {
      if (!mine()) return;
      state.records.push(rec);
      if (rec.collectedVia === "Live") {
        state.newKeys.add(rec.key);
        queueLiveNotice(rec);
      }
      if (state.dailyProgress?.inCard) state.dailyProgress.found = state.records.length;
      scheduleRender();
    },
  };
}

async function startRun() {
  setupError("");
  const s = state.settings;
  const start = fromLocalInput($("#start").value);
  const end = fromLocalInput($("#end").value);
  if (!s.channels.length) return setupError(t("run.errChannel"));
  if (!start || !end) return setupError(t("run.errDates"));
  if (start >= end) return setupError(t("run.errOrder"));
  if (s.mode === "live" && end <= new Date()) return setupError(t("mode.hintLiveNeedsFuture"));
  if (state.dailyRunning) return toast(t("daily.running"), "warn");
  if (state.records.length > state.exported && !confirm(t("run.confirmNew"))) return;

  if (state.summary?.recs === state.records && !state.summary.busy) state.summary = null;
  newRecords({ start, end, mode: s.mode, keywords: [...s.keywords], excludes: [...s.excludes], options: { ...s.options }, source: "collect" });
  setMessagesOpen(true); // collecting by hand is done to look at the messages
  setRunning(true);
  renderAll();
  renderSummary();

  const collector = new Collector(state.service, {
    ...collectHandlers(state.run),
    onLog: (level, msg) => toast(msg, level === "warn" ? "warn" : "info"),
  });
  state.collector = collector;
  try {
    await collector.run({
      channels: [...s.channels], keywords: s.keywords, excludes: s.excludes, options: s.options, start, end, mode: s.mode,
      pollSeconds: s.pollSeconds,
    });
    toast(t("run.finished", { n: fmtNum(state.records.length) }));
  } catch (err) {
    state.run.phase = "stopped";
    setupError(humanError(err));
  } finally {
    if (collector.summary) {
      state.run.failed = collector.summary.failed;
      state.run.doLive = collector.summary.doLive;
      state.run.doHistory = collector.summary.doHistory;
    }
    state.collector = null;
    setRunning(false);
    renderAll();
    dailyTick(); // a report that waited for this run
  }
}

// ================================================================ rendering
let rafPending = false;
function scheduleRender() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    renderAll();
  });
}

function renderAll() {
  renderMessages();
  renderAIControls();
  if (!messagesOpen()) return; // folded away: nothing there to keep up to date
  renderStats();
  renderProgress();
  renderFilterOptions();
  renderResults();
  renderViewControls();
}

// ---- the messages panel (folded away unless wanted)
const messagesOpen = () => !$("#msgs-body").hidden;
function setMessagesOpen(open) {
  if (state.settings.view.showMessages !== open) {
    state.settings.view = { ...state.settings.view, showMessages: open };
    saveSettings();
  }
  renderAll();
}
function renderMessages() {
  const has = state.records.length > 0 || state.running;
  const open = has && state.settings.view.showMessages;
  $("#messages").hidden = !has;
  $("#msgs-body").hidden = !open;
  $("#msgs-toggle").setAttribute("aria-expanded", String(open));
  setText($("#msgs-label"), t(open ? "msgs.hide" : "msgs.show", { n: fmtNum(state.records.length) }));
}

function renderStats() {
  const chans = [...state.channels.values()].filter((c) => !c.failed);
  $("#stat-kept").textContent = fmtNum(state.records.length);
  $("#stat-scanned").textContent = fmtNum(chans.reduce((n, c) => n + (c.scanned || 0), 0));
  $("#stat-channels").textContent = fmtNum(chans.length);
  $("#stat-live").textContent = fmtNum(state.records.filter((r) => r.collectedVia === "Live").length);
}

function renderProgress() {
  const run = state.run;
  if (!run) return;
  const phase = $("#phase");
  phase.dataset.phase = run.phase || "resolving";
  phase.textContent = t(run.phase ? `phase.${run.phase}` : "phase.starting");
  $("#phase-detail").textContent =
    run.phase === "live" && run.until ? t("phase.until", { until: fmtDate(run.until) }) : fmtRange(run.start, run.end);

  const startSec = run.start.getTime() / 1000;
  const endSec = run.end.getTime() / 1000;
  const items = [...state.channels.values()].map((c) => {
    const li = el("li", "progress-item");
    li.dataset.status = c.status;
    const title = el("span", "progress-title");
    const name = el("span", "", c.title || c.ref);
    name.dir = "auto";
    title.append(name, el("span", "status-tag", t(`status.${c.status}`)));
    const count = el("span", "progress-count",
      c.failed ? c.error || "" : t("progress.counts", { kept: fmtNum(c.kept || 0), scanned: fmtNum(c.scanned || 0) }));
    const bar = el("div", "bar");
    const fill = el("i");
    let pct = 0;
    if (["scanned", "done"].includes(c.status)) pct = 100;
    else if (c.status === "scanning" && c.oldestSeen) pct = Math.min(99, ((endSec - c.oldestSeen) / (endSec - startSec)) * 100);
    fill.style.width = `${Math.max(0, pct)}%`;
    bar.append(fill);
    li.append(title, count, bar);
    if (c.status === "error" && c.error) li.title = c.error;
    return li;
  });
  $("#progress-list").replaceChildren(...items);
}

function renderFilterOptions() {
  const sel = $("#channel-filter");
  const current = sel.value;
  const counts = new Map();
  for (const r of state.records) counts.set(r.channelId, (counts.get(r.channelId) || 0) + 1);
  const opts = [el("option", "", t("res.allChannels", { n: fmtNum(state.records.length) }))];
  opts[0].value = "";
  for (const c of state.channels.values()) {
    if (c.failed) continue;
    const o = el("option", "", `${c.title} (${fmtNum(counts.get(c.peerId) || 0)})`);
    o.value = c.peerId;
    opts.push(o);
  }
  sel.replaceChildren(...opts);
  sel.value = [...sel.options].some((o) => o.value === current) ? current : "";
}

function highlightInto(node, text, regex) {
  if (!regex) {
    node.textContent = text;
    return;
  }
  let last = 0;
  regex.lastIndex = 0;
  for (const m of text.matchAll(regex)) {
    if (!m[0]) continue;
    node.append(document.createTextNode(text.slice(last, m.index)), el("mark", "", m[0]));
    last = m.index + m[0].length;
  }
  node.append(document.createTextNode(text.slice(last)));
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    const s = x.host + (x.pathname === "/" ? "" : x.pathname) + x.search;
    return s.length > 48 ? s.slice(0, 46) + "…" : s;
  } catch {
    return u;
  }
}

function externalLink(href, text, cls = "") {
  const a = el("a", cls, text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer nofollow";
  return a;
}

function messageEl(rec, regex, repeats) {
  const li = el("li", "msg");
  if (state.newKeys.has(rec.key)) li.classList.add("is-new");
  if (state.selected.has(rec.key)) li.classList.add("is-selected");

  const pick = el("input", "msg-select");
  pick.type = "checkbox";
  pick.checked = state.selected.has(rec.key);
  pick.title = t("res.select");
  pick.setAttribute("aria-label", t("res.select"));
  pick.addEventListener("change", () => {
    if (pick.checked) state.selected.add(rec.key);
    else state.selected.delete(rec.key);
    li.classList.toggle("is-selected", pick.checked);
    onSelectionChanged();
  });

  const body = el("div", "msg-body");
  const head = el("div", "msg-head");
  const chName = el("span", "msg-channel", rec.channelTitle);
  chName.dir = "auto";
  const time = el("time", "msg-time", fmtDate(rec.postedAt));
  time.dateTime = rec.postedAt.toISOString();
  head.append(chName, time);
  if (rec.sender && rec.sender !== rec.channelTitle) head.append(el("span", "msg-meta", t("res.by", { name: rec.sender })));
  if (rec.forwardedFrom) head.append(el("span", "msg-meta", t("res.forwarded", { name: rec.forwardedFrom })));
  if (rec.collectedVia === "Live") head.append(el("span", "tag tag-live", t("res.live")));
  for (const kw of rec.matchedKeywords) head.append(el("span", "tag tag-kw", kw));
  const copies = repeats?.get(rec);
  if (copies?.length) {
    // "Hide repeats": the same text posted again (in this channel or others) is folded into its first post.
    const others = [...new Set(copies.filter((c) => c.channelId !== rec.channelId).map((c) => c.channelTitle))];
    const tag = el("span", "tag tag-rep",
      others.length ? t("res.alsoIn", { list: others.join(", ") }) : t("res.postedTimes", { n: fmtNum(copies.length + 1) }));
    tag.dir = "auto";
    tag.title = copies.map((c) => `${c.channelTitle} · ${fmtDate(c.postedAt)}`).join("\n");
    head.append(tag);
  }

  const text = el("p", "msg-text clamped");
  text.dir = "auto";
  highlightInto(text, rec.text, regex);
  text.title = t("res.expand");
  text.addEventListener("click", () => text.classList.toggle("clamped"));
  body.append(head, text);

  const safeLinks = rec.links.filter((u) => SAFE_URL.test(u));
  if (safeLinks.length) {
    const links = el("div", "msg-links");
    for (const u of safeLinks) {
      const a = externalLink(u, "🔗 " + shortUrl(u));
      a.title = u;
      a.dir = "ltr";
      links.append(a);
    }
    body.append(links);
  }
  const actions = el("div", "msg-actions");
  if (rec.messageLink) {
    const open = externalLink(rec.messageLink, t("res.open"));
    const copy = el("a", "", t("res.copy"));
    copy.href = rec.messageLink;
    copy.addEventListener("click", (e) => {
      e.preventDefault();
      copyText(rec.messageLink, t("res.copied"));
    });
    actions.append(open, copy);
  }
  body.append(actions);
  li.append(pick, avatar(rec.channelTitle), body);
  return li;
}

// ---- what's on screen: search, channel, time, repeats and sort order
const repeatKeys = new WeakMap();
function repeatKeyOf(rec) {
  let k = repeatKeys.get(rec);
  if (k === undefined) repeatKeys.set(rec, (k = repeatKey(rec.text)));
  return k;
}

let viewMemo = null;
/** {list, repeats, hidden}: the messages on screen in the chosen order (memoized per render). */
function view() {
  const v = state.settings.view;
  const q = normalizeText($("#search").value.trim());
  const ch = $("#channel-filter").value;
  const key = [state.records.length, q, ch, v.time, v.sort, v.hideRepeats, Math.floor(Date.now() / 30000)].join("\u0000");
  if (viewMemo?.records === state.records && viewMemo.key === key) return viewMemo.value;
  let list = state.records;
  if (ch) list = list.filter((r) => r.channelId === ch);
  if (TIME_FILTERS[v.time]) {
    const since = Date.now() - TIME_FILTERS[v.time];
    list = list.filter((r) => r.postedAt.getTime() >= since);
  }
  if (q) {
    list = list.filter((r) =>
      normalizeText(r.text).includes(q) || normalizeText(r.channelTitle).includes(q) ||
      normalizeText(r.sender).includes(q) || r.links.some((l) => l.toLowerCase().includes(q)));
  }
  let repeats = null;
  let hidden = 0;
  if (v.hideRepeats) {
    const folded = collapseRepeats(list, repeatKeyOf);
    hidden = list.length - folded.kept.length;
    list = folded.kept;
    repeats = folded.repeats;
  }
  const dir = v.sort === "old" ? -1 : 1;
  list = [...list].sort((a, b) => dir * (b.postedAt - a.postedAt || b.messageId - a.messageId));
  const value = { list, repeats, hidden };
  viewMemo = { records: state.records, key, value };
  return value;
}
const filteredRecords = () => view().list;
const hasFilters = () => !!($("#search").value.trim() || $("#channel-filter").value || TIME_FILTERS[state.settings.view.time]);

function renderResults() {
  const { list, repeats, hidden } = view();
  const regex = state.run?.highlighter || null;
  const shown = list.slice(0, state.visible);
  $("#results-list").replaceChildren(...shown.map((r) => messageEl(r, regex, repeats)));
  state.newKeys.clear();
  $("#empty-state").hidden = state.records.length > 0;
  $("#more-btn").hidden = list.length <= shown.length;
  $("#more-btn").textContent = t("res.more", { n: fmtNum(list.length - shown.length) });
  const total = state.records.length;
  const meta = [];
  if (total) {
    meta.push(hasFilters()
      ? t("res.matching", { n: fmtNum(list.length), total: fmtNum(total) })
      : t("res.showing", { shown: fmtNum(shown.length), total: fmtNum(list.length) }));
  }
  if (hidden) meta.push(t("res.repeatsHidden", { n: fmtNum(hidden) }));
  $("#results-meta").textContent = meta.join(" · ");
  renderSelectionBar();
}

/** Toolbar controls that are kept in the settings (time filter, order, repeats, export choice). */
function renderViewControls() {
  const v = state.settings.view;
  $("#time-filter").value = v.time;
  $("#sort-order").value = v.sort;
  $("#hide-repeats").checked = v.hideRepeats;
  renderExportScope();
}

const EXPORT_SCOPES = ["all", "shown", "selected"];
/** The export choice in effect ("selected" falls back to "all" while nothing is selected). */
function exportScope() {
  const s = state.settings.view.exportScope;
  return !EXPORT_SCOPES.includes(s) || (s === "selected" && !state.selected.size) ? "all" : s;
}

function renderExportScope() {
  const sel = $("#export-scope");
  if (sel.options.length !== EXPORT_SCOPES.length) {
    sel.replaceChildren(...EXPORT_SCOPES.map((k) => Object.assign(el("option"), { value: k })));
  }
  const counts = { all: state.records.length, shown: filteredRecords().length, selected: state.selected.size };
  const label = { all: "export.scopeAll", shown: "export.scopeShown", selected: "export.scopeSelected" };
  // Update the options in place: replacing them would close the list while it is open.
  for (const o of sel.options) {
    setText(o, t(label[o.value], { n: fmtNum(counts[o.value]) }));
    o.disabled = o.value === "selected" && !counts.selected;
  }
  sel.value = exportScope();
  sel.disabled = !state.records.length;
  $("#export-btn").disabled = !state.records.length;
}

function setView(patch) {
  state.settings.view = { ...state.settings.view, ...patch };
  saveSettings();
  state.visible = PAGE;
  renderResults();
  renderAIControls();
  renderViewControls();
}

function renderSelectionBar() {
  // Forget selected messages that no longer exist (e.g. after a new run).
  $("#sel-bar").hidden = !state.records.length;
  $("#sel-count").textContent = state.selected.size ? t("res.selected", { n: fmtNum(state.selected.size) }) : "";
  $("#sel-clear").hidden = !state.selected.size;
  const sum = $("#sel-summarize");
  const n = state.selected.size || filteredRecords().length;
  sum.hidden = !n;
  setText(sum, t(state.selected.size ? "rep.sumSelected" : "rep.sumShown", { n: fmtNum(n) }));
  sum.disabled = state.aiBusy || state.dailyRunning;
}

function onSelectionChanged() {
  renderSelectionBar();
  renderAIControls();
  renderExportScope();
}

function initResults() {
  let timer;
  $("#search").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => setView({}), 150);
  });
  $("#channel-filter").addEventListener("change", () => setView({}));
  $("#time-filter").addEventListener("change", (e) => setView({ time: e.target.value }));
  $("#sort-order").addEventListener("change", (e) => setView({ sort: e.target.value }));
  $("#hide-repeats").addEventListener("change", (e) => setView({ hideRepeats: e.target.checked }));
  $("#export-scope").addEventListener("change", (e) => {
    state.settings.view = { ...state.settings.view, exportScope: e.target.value };
    saveSettings();
  });
  $("#more-btn").addEventListener("click", () => {
    state.visible += PAGE;
    renderResults();
  });
  $("#sel-all").addEventListener("click", () => {
    for (const r of filteredRecords()) state.selected.add(r.key);
    renderResults();
    onSelectionChanged();
  });
  $("#sel-clear").addEventListener("click", () => {
    state.selected.clear();
    renderResults();
    onSelectionChanged();
  });
  $("#export-btn").addEventListener("click", exportExcel);
  $("#sel-summarize").addEventListener("click", () => {
    const recs = state.selected.size ? state.records.filter((r) => state.selected.has(r.key)) : filteredRecords();
    runSummary(recs);
    $("#report-card").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("#msgs-toggle").addEventListener("click", () => setMessagesOpen(!messagesOpen()));
}

// ================================================================ Excel
function buildMeta(run, chans, failed) {
  const tz = timeZoneLabel();
  const method = [
    run.doHistory !== false && run.mode !== "live" ? t("meta.history") : null,
    (run.doLive ?? run.mode !== "history") ? t("meta.live") : null,
  ].filter(Boolean).join(" + ");
  const o = run.options;
  const yn = (b) => t(b ? "meta.yes" : "meta.no");
  return [
    [t("meta.generated"), `${fmtDate(new Date())} (${tz})`],
    [t("meta.period"), `${fmtRange(run.start, run.end)} (${tz})`],
    [t("meta.method"), method],
    [t("meta.channels"), chans.map((c) => `${c.title} - ${c.source}`).join("\n")],
    [t("meta.notFound"), failed.join("\n") || "-"],
    [t("meta.keywords"), run.keywords.join(", ") || t("meta.noKeywords")],
    [t("meta.exclude"), (run.excludes || []).join(", ") || "-"],
    [t("meta.match"), t("meta.matchText", {
      match: t(o.match === "all" ? "setup.all" : "setup.any"),
      cs: yn(o.caseSensitive), ww: yn(o.wholeWord), links: yn(o.searchInLinks),
    })],
    [t("meta.forwarded"), t(o.skipForwarded ? "meta.fwdSkipped" : "meta.fwdIncluded")],
  ];
}

/** The filters on screen, in words (for the Excel summary sheet). */
function describeFilters() {
  const v = state.settings.view;
  const parts = [];
  const q = $("#search").value.trim();
  if (q) parts.push(t("meta.fSearch", { q }));
  const ch = $("#channel-filter").value;
  if (ch) parts.push(t("meta.fChannel", { name: state.channels.get(ch)?.title || ch }));
  if (TIME_FILTERS[v.time]) parts.push(t(`res.time${v.time}`));
  if (v.hideRepeats) parts.push(t("res.hideRepeats"));
  return parts.join(", ") || t("meta.noFilter");
}

async function exportExcel() {
  const run = state.run;
  if (!run || !state.records.length) return;
  const scope = exportScope();
  const records =
    scope === "selected" ? state.records.filter((r) => state.selected.has(r.key)) : scope === "shown" ? filteredRecords() : state.records;
  if (!records.length) return toast(t("export.empty"), "warn");
  const btn = $("#export-btn");
  btn.disabled = true;
  try {
    let chans = [...state.channels.values()].filter((c) => !c.failed);
    const failed = [...state.channels.values()].filter((c) => c.failed).map((c) => c.ref);
    const meta = buildMeta(run, chans, failed);
    meta.push([t("meta.exported"), scope === "all" ? t("meta.exportedAll")
      : scope === "selected" ? t("meta.exportedSelected") : t("meta.exportedShown", { filters: describeFilters() })]);
    if (state.running) meta.push([t("meta.note"), t("meta.running")]);
    if (scope !== "all") {
      const used = new Set(records.map((r) => r.channelId));
      chans = chans.filter((c) => used.has(c.peerId)); // no empty channel sheets
    }
    const summary = state.summary?.recs === state.records && !state.summary.error && !state.summary.busy ? state.summary.text : "";
    await downloadWorkbook(records, meta, chans.map((c) => ({ title: c.title, source: c.source })),
      reportFileName(run.start, run.end), { summary });
    if (scope === "all") state.exported = records.length;
    toast(t("export.done", { n: fmtNum(records.length) }));
  } catch (err) {
    toast(t("export.failed", { error: err.message || err }), "error");
  } finally {
    btn.disabled = !state.records.length;
  }
}

// ================================================================ AI summary
const PERIOD_HOURS = { "24h": 24, "3d": 72, "7d": 168 };
/** The period "Make report" covers: {start, end} or {error}. */
function reportPeriod(now = new Date()) {
  const r = state.settings.report;
  if (r.period === "custom") {
    const start = fromLocalInput(r.from);
    let end = fromLocalInput(r.to);
    if (!start || !end) return { error: t("run.errDates") };
    if (end > now) end = new Date(now);
    if (start >= end) return { error: t("run.errOrder") };
    return { start, end };
  }
  if (PERIOD_HOURS[r.period]) return { start: new Date(now.getTime() - PERIOD_HOURS[r.period] * 3600e3), end: new Date(now) };
  return reportWindow(daily.load().lastRun, now); // since the previous report
}

function setReport(patch) {
  state.settings.report = { ...state.settings.report, ...patch };
  saveSettings();
  renderAIControls();
}

/** The report card: what a report will cover, and the state of its buttons. */
function renderAIControls() {
  const s = state.settings;
  const busy = state.aiBusy || state.dailyRunning;
  const n = s.channels.length;
  const sources = $("#rep-sources");
  setText(sources, n
    ? t("rep.sources", { n: fmtNum(n), kw: s.keywords.length ? t("rep.kwSome", { n: fmtNum(s.keywords.length) }) : t("rep.kwNone") })
    : t("rep.noChannels"));
  sources.classList.toggle("is-warn", !n);

  const period = s.report.period;
  for (const b of $$("[data-period]")) {
    b.setAttribute("aria-checked", String(b.dataset.period === period));
    b.disabled = busy;
  }
  $("#rep-custom").hidden = period !== "custom";
  for (const [id, key] of [["#rep-from", "from"], ["#rep-to", "to"]]) {
    const input = $(id);
    if (document.activeElement !== input) input.value = s.report[key];
    input.disabled = busy;
  }
  const win = reportPeriod();
  const covers = $("#rep-covers");
  const first = period === "since" && !daily.load().lastRun;
  setText(covers, win.error || t(first ? "rep.coversFirst" : "rep.covers", { range: fmtRange(win.start, win.end) }));
  covers.classList.toggle("is-error", !!win.error);

  setText($("#ai-provider"), activeKey()
    ? t("ai.using", { provider: providerName(activeProvider()) })
    : t(state.demo ? "rep.demoAI" : "rep.noKey"));
  $("#ai-lang").value = s.ai.lang;
  for (const id of ["#daily-style", "#daily-length", "#ai-lang", "#ai-focus", "#daily-send", "#daily-ai", "#daily-excel"]) $(id).disabled = busy;
  $("#rep-run").hidden = busy;
  $("#ai-cancel").hidden = !busy;
  if (state.records.length) renderSelectionBar();
}

// ---- providers & keys
const providerName = providerLabel;
/** The chosen provider; before any choice, whichever has a key (Gemini when none). */
function activeProvider() {
  const chosen = state.settings.ai.provider;
  if (chosen) return chosen;
  return state.keys.anthropic && !state.keys.gemini ? "anthropic" : "gemini";
}
const activeKey = () => state.keys[activeProvider()] || "";
const geminiModel = () => state.settings.ai.geminiModel || state.settings.ai.geminiResolved || GEMINI_DEFAULT_MODEL;
function summarizeWith(prompt, extra = {}) {
  const provider = activeProvider();
  return summarize({
    provider, apiKey: activeKey(), model: provider === "gemini" ? geminiModel() : undefined, speed: state.settings.ai.speed, prompt, ...extra,
  });
}
function resultMeta(res) {
  const p = { model: res.model, inTok: fmtNum(res.inTokens), outTok: fmtNum(res.outTokens) };
  return [
    res.costUSD == null ? t("ai.footerFree", p) : t("ai.footer", { ...p, cost: res.costUSD.toFixed(3) }),
    res.fallbackRan ? t("ai.footerFallback", { model: res.model }) : "",
  ].filter(Boolean).join(" · ");
}

function renderDigestInto(node, text) {
  const blocks = digestLines(text).map((toks) => {
    if (!toks.length) return el("div", "ai-gap");
    const line = el("div", "ai-line");
    const plain = toks.map((tok) => tok.text).join("");
    if (plain.startsWith("• ")) line.classList.add("ai-bullet");
    if (toks.every((tok) => tok.bold)) line.classList.add("ai-heading");
    for (const tok of toks) {
      let n = tok.url ? externalLink(tok.url, tok.text) : document.createTextNode(tok.text);
      if (tok.bold && !line.classList.contains("ai-heading")) {
        const b = el("b");
        b.append(n);
        n = b;
      }
      line.append(n);
    }
    return line;
  });
  // One direction for the whole digest, by its language: lines that start with a name in the
  // other script stay in place instead of flipping.
  node.dir = textDirection(text);
  node.replaceChildren(...blocks);
}

// ---- progress while waiting for an answer
let ticker = 0;
/** Refresh the clocks and countdowns twice a second while the AI or a daily report is working. */
function startTicker() {
  if (!ticker) ticker = setInterval(onTick, 500);
}
function onTick() {
  if (!state.aiBusy && !state.dailyRunning) {
    clearInterval(ticker);
    ticker = 0;
  }
  renderAIStatus();
  renderDailyStatus();
}

/**
 * What the AI is doing now, in words.
 * @param p {provider, n, phase:'sending'|'waiting'|'thinking'|'retry', writing, attempt, of, until, reason}
 */
function aiPhaseText(p) {
  const service = providerLabel(p.provider);
  if (p.phase === "retry") {
    const key = { rate: "ai.retryRate", network: "ai.retryNetwork" }[p.reason] || "ai.retryBusy";
    const s = Math.max(0, Math.ceil((p.until - Date.now()) / 1000));
    return t(key, { service, s: fmtNum(s), attempt: fmtNum(p.attempt), of: fmtNum(p.of) });
  }
  if (p.writing) return t("ai.phaseWriting", { service });
  // A request is sent within a moment; after that the service is working on it, even if it hasn't answered yet.
  const sent = p.phase !== "sending" || Date.now() - (p.phaseAt || 0) > SENT_AFTER_MS;
  return sent ? t("ai.phaseThinking", { service }) : t("ai.phaseSending", { n: fmtNum(p.n), service });
}

/** What a report being made is doing right now. */
function reportStepText(p) {
  if (p.step === "ai" && p.ai) return aiPhaseText(p.ai);
  if (p.step === "send") return t("daily.stepSend", { name: targetName() || t("daily.targetMe") });
  const text = t("daily.stepCollect", { n: fmtNum(p.n) });
  return p.found ? `${text} ${t("rep.found", { n: fmtNum(p.found) })}` : text;
}

function renderAIStatus() {
  const rp = state.dailyRunning && state.dailyProgress?.inCard ? state.dailyProgress : null;
  const ai = rp ? (rp.step === "ai" ? rp.ai : null) : state.summary?.busy ? state.summary.progress : null;
  const p = rp || ai;
  $("#ai-status").hidden = !p;
  const slow = !!ai && !ai.writing && ai.phase !== "retry" && Date.now() - ai.startedAt > SLOW_MS;
  $("#ai-slow").hidden = !slow;
  if (!p) return;
  const text = rp ? reportStepText(rp) : aiPhaseText(ai);
  setText($("#ai-phase"), text);
  setText($("#ai-clock"), fmtClock(Date.now() - p.startedAt));
  if (slow) setText($("#ai-slow"), t("ai.slow"));
  // Screen readers hear each new step once (not every tick of a countdown).
  const step = `${rp?.step}:${ai?.phase}:${ai?.attempt}:${ai?.writing}:${slow}`;
  if (p.announced !== step) {
    p.announced = step;
    $("#ai-live").textContent = slow ? `${text} ${t("ai.slow")}` : text;
  }
}

function renderSummary() {
  const s = state.summary;
  const out = $("#ai-output");
  renderAIControls();
  renderAIStatus();
  if (!s) {
    out.hidden = true;
    return;
  }
  out.hidden = false;
  out.classList.toggle("is-busy", !!s.busy);
  const textBox = $("#ai-text");
  if (s.text) renderDigestInto(textBox, s.text);
  else textBox.replaceChildren();
  textBox.setAttribute("aria-busy", String(!!s.busy));
  const notice = typeof s.notice === "function" ? s.notice() : s.notice;
  $("#ai-notice").textContent = notice || "";
  $("#ai-notice").hidden = !notice;
  $("#ai-notice").classList.toggle("is-error", !!s.error);
  $("#ai-notice").classList.toggle("is-ok", !!s.ok && !s.error);
  $("#ai-meta").textContent = typeof s.meta === "function" ? s.meta() : s.meta || "";
  $("#ai-copy").hidden = !!s.busy || !s.text;
  $("#ai-send").hidden = !!s.busy || !s.text || !!s.error;
  $("#ai-send").textContent = sendLabel();
  $("#rep-excel").hidden = !!s.busy || !s.text || s.recs !== state.records || !state.records.length;
  $("#ai-close").hidden = !!s.busy;
}

function showSummary(s) {
  state.summary = s;
  renderSummary();
}

/** Earliest and latest post time (without spreading a huge array into Math.min). */
function periodBounds(recs) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of recs) {
    const x = r.postedAt.getTime();
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  return [new Date(lo), new Date(hi)];
}
const periodOf = (recs) => fmtRange(...periodBounds(recs));

/** Summarize some of the collected messages (chosen in the messages panel). */
async function runSummary(recs) {
  if (state.aiBusy || state.dailyRunning) return;
  if (!recs.length) return toast(t("ai.nothing"), "warn");
  const s = state.settings;
  const period = periodOf(recs);
  const opts = {
    lang: s.ai.lang, length: s.daily.length, style: s.daily.style, focus: $("#ai-focus").value, period, keywords: state.run?.keywords || [],
  };
  const all = state.records; // the summary goes into this set's Excel file

  if (!activeKey()) {
    if (!state.demo) {
      toast(t("ai.noKey"), "warn");
      return openAISettings();
    }
    // Demo without a key: show a sample digest built locally.
    const lang = reportLang();
    const range = fmtRangeIn(lang, ...periodBounds(recs));
    showSummary({ text: localDigest(recs, { title: t("digest.title", { range }, lang), range, lang }), source: "manual",
      recs: all, notice: () => t("ai.demoNote") });
    return;
  }

  const prompt = buildPrompt(recs, opts);
  const abort = new AbortController();
  state.aiAbort = abort;
  state.aiBusy = true;
  const notes = [];
  if (prompt.used < prompt.total) notes.push(t("ai.truncated", { used: fmtNum(prompt.used), total: fmtNum(prompt.total) }));
  const progress = {
    provider: activeProvider(), n: prompt.used, phase: "sending", attempt: 1, of: 1, writing: false, startedAt: Date.now(), phaseAt: Date.now(),
  };
  const cur = { text: "", source: "manual", recs: all, busy: true, progress, notice: notes.join(" ") };
  showSummary(cur);
  startTicker();
  let raf = 0;
  try {
    const res = await summarizeWith(prompt, {
      signal: abort.signal,
      onStatus: (st) => {
        Object.assign(progress, st, { phaseAt: Date.now() });
        if (state.summary === cur) renderAIStatus();
      },
      onText: (snapshot) => {
        progress.writing = !!snapshot; // "" = starting over after an automatic retry
        cur.text = snapshot;
        if (!raf && state.summary === cur) raf = requestAnimationFrame(() => ((raf = 0), state.summary === cur && renderSummary()));
      },
    });
    const took = fmtClock(Date.now() - progress.startedAt);
    if (res.cutShort) notes.push(t("ai.cutShort"));
    showSummary({ text: res.text, source: "manual", recs: all, notice: notes.join(" "),
      meta: () => `${resultMeta(res)} · ${t("ai.took", { time: took })}` });
    addHistory({ source: "manual", text: res.text, count: prompt.used, period });
  } catch (err) {
    const partial = cur.text;
    if (err instanceof AICancelled) {
      if (state.summary === cur) showSummary(partial ? { ...cur, busy: false } : null);
    } else {
      // Keep whatever arrived before the error.
      showSummary({ text: partial, source: "manual", recs: all, error: true,
        notice: [err.message || String(err), partial ? t("ai.partial") : ""].filter(Boolean).join(" ") });
    }
  } finally {
    cancelAnimationFrame(raf);
    state.aiBusy = false;
    state.aiAbort = null;
    renderSummary();
    renderSelectionBar();
  }
}

// ---- sending to Telegram (Saved Messages, or the chat chosen under "Daily report")
const targetName = () => {
  const d = state.settings.daily;
  return d.target ? d.targetTitle || d.target : "";
};
const sendLabel = () => (targetName() ? t("ai.sendTo", { name: targetName() }) : t("ai.send"));

function sendError(err) {
  const msg = err?.errorMessage || err?.message || String(err);
  if (/CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHAT_SEND_\w*FORBIDDEN|CHAT_RESTRICTED|USER_BANNED_IN_CHANNEL|CHANNEL_PRIVATE/.test(msg)) {
    return t("send.forbidden", { name: targetName() || t("daily.targetMe") });
  }
  return humanError(err);
}

async function sendSummaryToTelegram() {
  const text = state.summary?.text;
  if (!text) return;
  const btn = $("#ai-send");
  btn.disabled = true;
  const name = targetName();
  try {
    await state.service.send(state.settings.daily.target, toTelegramParts(text));
    toast(state.demo ? t("ai.demoSend") : name ? t("ai.sentTo", { name }) : t("ai.sent"));
  } catch (err) {
    toast(t("ai.sendFailed", { error: sendError(err) }), "error", 9000);
  } finally {
    btn.disabled = false;
  }
}

function initAI() {
  for (const b of $$("[data-period]")) {
    b.addEventListener("click", () => {
      const patch = { period: b.dataset.period };
      if (patch.period === "custom" && !state.settings.report.from) {
        const now = new Date();
        Object.assign(patch, { from: toLocalInput(new Date(now.getTime() - 24 * 3600e3)), to: toLocalInput(now) });
      }
      setReport(patch);
      if (patch.period === "custom") $("#rep-from").focus();
    });
  }
  $("#rep-sources").addEventListener("click", () => {
    if (state.settings.channels.length) return;
    $("#channel-input").scrollIntoView({ behavior: "smooth", block: "center" });
    $("#channel-input").focus({ preventScroll: true });
  });
  $("#rep-from").addEventListener("change", (e) => setReport({ from: e.target.value }));
  $("#rep-to").addEventListener("change", (e) => setReport({ to: e.target.value }));
  $("#ai-lang").addEventListener("change", (e) => {
    state.settings.ai = { ...state.settings.ai, lang: e.target.value };
    saveSettings();
  });
  $("#rep-run").addEventListener("click", () => runDaily(true));
  $("#ai-focus").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runDaily(true);
  });
  $("#ai-cancel").addEventListener("click", () => {
    if (state.dailyRunning) {
      state.dailyAbort?.abort();
      state.reportCollector?.stop();
    } else state.aiAbort?.abort();
  });
  $("#ai-copy").addEventListener("click", () => copyText(toPlain(state.summary?.text || ""), t("ai.copied")));
  $("#ai-send").addEventListener("click", sendSummaryToTelegram);
  $("#rep-excel").addEventListener("click", () => {
    state.settings.view = { ...state.settings.view, exportScope: "all" };
    exportExcel();
  });
  $("#ai-close").addEventListener("click", () => showSummary(null));
  $("#ai-history-btn").addEventListener("click", openHistory);

  // ---- settings dialog
  $("#ai-settings-btn").addEventListener("click", openAISettings);
  $("#ai-provider").addEventListener("click", openAISettings);
  $("#ai-settings-close").addEventListener("click", () => $("#ai-settings").close());
  for (const b of $$("[data-provider]")) {
    b.addEventListener("click", () => {
      dialogProvider = b.dataset.provider;
      settingsError("");
      renderAISettings();
    });
  }
  for (const b of $$("[data-speed]")) {
    b.addEventListener("click", () => {
      state.settings.ai = { ...state.settings.ai, speed: b.dataset.speed };
      saveSettings();
      renderAISettings();
    });
  }
  $("#gemini-model").addEventListener("change", () => ($("#gemini-model").dataset.touched = "1"));
  $("#gemini-check").addEventListener("click", () => checkGeminiKey());
  $("#ai-settings-form").addEventListener("submit", (e) => {
    e.preventDefault();
    saveAISettings();
  });
  $("#ai-key-remove").addEventListener("click", async () => {
    await saveKeys({ [dialogProvider]: "" });
    toast(t("aiset.removed"));
    renderAISettings();
  });
}

let dialogProvider = "gemini";
let geminiModels = null; // models the Gemini key can use, after "Check key"

/**
 * A pasted key, without what copying tends to drag along: spaces, line breaks, quotes and the
 * invisible direction marks that phones and right-to-left pages add around Latin text.
 */
function cleanKey(value) {
  return String(value || "").replace(/[\s\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF"'`«»]/g, "");
}

function settingsError(msg) {
  const err = $("#ai-settings .form-error");
  err.textContent = msg || "";
  err.hidden = !msg;
}

function renderAISettings() {
  for (const b of $$("[data-provider]")) b.setAttribute("aria-checked", String(b.dataset.provider === dialogProvider));
  for (const p of $$("[data-panel]")) p.hidden = p.dataset.panel !== dialogProvider;
  for (const b of $$("[data-speed]")) b.setAttribute("aria-checked", String(b.dataset.speed === state.settings.ai.speed));
  for (const p of $$("[data-key-state]")) {
    const k = state.keys[p.dataset.keyState];
    p.textContent = k ? t("aiset.has", { tail: k.slice(-4) }) : t("aiset.none");
  }
  $("#ai-key-remove").hidden = !state.keys[dialogProvider];
  $("#ai-key-store").textContent = t(state.demo ? "aiset.storeDemo" : state.passphrase ? "aiset.storeVault" : "aiset.storeTab");
  // Gemini model list: Automatic + whatever this key can use (or the saved choice).
  const sel = $("#gemini-model");
  const ai = state.settings.ai;
  const chosen = sel.dataset.touched ? sel.value : ai.geminiModel || "";
  const resolved = geminiModels ? pickGeminiModel(geminiModels) : ai.geminiResolved;
  const auto = el("option", "", resolved ? t("aiset.modelAutoIs", { model: resolved }) : t("aiset.modelAuto"));
  auto.value = "";
  const ids = [...new Set([...(geminiModels || []), ...(chosen ? [chosen] : [])])];
  sel.replaceChildren(auto, ...ids.map((id) => {
    const o = el("option", "", id);
    o.value = id;
    return o;
  }));
  sel.value = chosen;
}

function openAISettings() {
  dialogProvider = activeProvider();
  geminiModels = null;
  for (const id of ["#ai-key", "#gemini-key"]) {
    $(id).value = "";
    $(id).type = "password";
  }
  for (const b of $$("#ai-settings .reveal-btn")) b.textContent = t("cred.show");
  delete $("#gemini-model").dataset.touched;
  $("#gemini-check-result").hidden = true;
  settingsError("");
  renderAISettings();
  $("#ai-settings").showModal();
}

/** Ask Google which models the key can use. Returns false (and shows why) when the key doesn't work. */
async function checkGeminiKey(key = cleanKey($("#gemini-key").value) || state.keys.gemini) {
  const out = $("#gemini-check-result");
  if (!key) {
    settingsError(t("aiset.needKey"));
    return false;
  }
  settingsError("");
  const btn = $("#gemini-check");
  btn.disabled = true;
  btn.textContent = t("aiset.checking");
  try {
    geminiModels = await listGeminiModels(key);
    out.textContent = t("aiset.checkOk", { n: fmtNum(geminiModels.length) });
    out.className = "small ok-note";
    out.hidden = false;
    renderAISettings();
    return true;
  } catch (err) {
    out.hidden = true;
    settingsError(err.message || String(err));
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = t("aiset.check");
  }
}

async function saveAISettings() {
  settingsError("");
  const typed = { anthropic: cleanKey($("#ai-key").value), gemini: cleanKey($("#gemini-key").value) };
  if (typed.anthropic && !/^sk-ant-[\w-]{10,}$/.test(typed.anthropic)) return settingsError(t("aiset.bad"));
  // Google issues both the classic "AIza…" keys and newer "AQ.…" keys; the real check is asking Google.
  if (typed.gemini && !/^[\w.-]{20,}$/.test(typed.gemini)) return settingsError(t("aiset.badGemini"));
  if (!typed[dialogProvider] && !state.keys[dialogProvider]) return settingsError(t("aiset.needKey"));
  // A new Gemini key is checked first (free), which also gives the automatic model choice.
  if (dialogProvider === "gemini" && !geminiModels && (typed.gemini || !state.settings.ai.geminiResolved)) {
    if (!(await checkGeminiKey(typed.gemini || state.keys.gemini))) return;
  }
  state.settings.ai = {
    ...state.settings.ai,
    provider: dialogProvider,
    geminiModel: $("#gemini-model").value,
    geminiResolved: geminiModels ? pickGeminiModel(geminiModels) : state.settings.ai.geminiResolved,
  };
  saveSettings();
  const changes = {};
  if (typed.anthropic) changes.anthropic = typed.anthropic;
  if (typed.gemini) changes.gemini = typed.gemini;
  await saveKeys(changes);
  toast(t("aiset.saved"));
  $("#ai-settings").close();
}

/** Keep the keys with the login: tab-only, or inside the encrypted vault with "Remember me". */
async function saveKeys(changes) {
  state.keys = { ...state.keys, ...changes };
  renderAIControls();
  if (state.demo) return;
  const data = { ...(state.login || tabLogin.load() || {}) };
  data.aiKey = state.keys.anthropic || undefined;
  data.geminiKey = state.keys.gemini || undefined;
  state.login = data;
  tabLogin.save(data);
  if (state.passphrase) await vault.save(data, state.passphrase);
}

// ================================================================ daily report
const daily = {
  load: () => (state.demo ? state.dailyMem : dailyStore.load()),
  save: (d) => (state.demo ? (state.dailyMem = d) : dailyStore.save(d)),
};
const targetCheck = { busy: false, error: "" };

function renderDaily() {
  const d = state.settings.daily;
  $("#daily-enabled").checked = d.enabled;
  $("#daily-fields").hidden = !d.enabled;
  renderDailyTimes();
  const days = scheduleOf(d).days;
  for (const b of $$("#daily-days button")) {
    b.setAttribute("aria-pressed", String(days.includes(+b.dataset.day)));
    setText(b, t(`day.${b.dataset.day}`));
  }
  $("#daily-style").value = d.style;
  $("#daily-length").value = d.length;
  $("#daily-ai").checked = d.ai;
  $("#daily-send").checked = d.send;
  $("#daily-target-row").hidden = !d.send;
  const target = $("#daily-target");
  if (document.activeElement !== target && !targetCheck.error && !targetCheck.busy) target.value = d.target;
  renderTargetState();
  $("#daily-excel").checked = d.excel;
  $("#daily-notify").checked = d.notify && notifyAllowed();
  renderDailyStatus();
  renderSendLabel();
  renderAIControls();
}

/** The report times. Rebuilt only when their number changes, so a time being edited keeps its focus. */
function renderDailyTimes() {
  const times = state.settings.daily.times;
  const box = $("#daily-times");
  const sig = `${times.length}|${getLang()}`;
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    const items = times.map((_, i) => {
      const item = el("span", "time-item");
      const input = el("input");
      input.type = "time";
      input.required = true;
      input.dir = "ltr";
      input.setAttribute("aria-label", t("daily.times"));
      input.addEventListener("change", () => {
        if (!/^\d{2}:\d{2}$/.test(input.value)) return;
        const next = [...state.settings.daily.times];
        next[i] = input.value;
        saveDaily({ times: next }, true);
      });
      item.append(input);
      if (times.length > 1) {
        const x = el("button", "icon-btn", "✕");
        x.type = "button";
        x.addEventListener("click", () => saveDaily({ times: state.settings.daily.times.filter((_, j) => j !== i) }, true));
        item.append(x);
      }
      return item;
    });
    if (times.length < MAX_TIMES) {
      const add = el("button", "btn btn-link btn-xs", t("daily.addTime"));
      add.type = "button";
      add.addEventListener("click", () => {
        const list = state.settings.daily.times;
        const last = normTime(list[list.length - 1]);
        const h = (parseInt(last, 10) + 4) % 24; // suggest 4 hours after the last one
        saveDaily({ times: [...list, `${String(h).padStart(2, "0")}:${last.slice(3)}`] }, true);
        $$("#daily-times input").pop()?.focus();
      });
      items.push(add);
    }
    box.replaceChildren(...items);
    for (const e of $$("input, button", box)) e.disabled = state.running;
  }
  $$(".time-item", box).forEach((item, i) => {
    const input = $("input", item);
    if (document.activeElement !== input && input.value !== times[i]) input.value = times[i];
    $("button", item)?.setAttribute("aria-label", t("daily.removeTime", { time: times[i] }));
  });
}

function renderTargetState() {
  const d = state.settings.daily;
  const hint = $("#daily-target-state");
  hint.classList.toggle("is-error", !!targetCheck.error);
  let lines;
  if (targetCheck.busy) lines = [t("daily.targetChecking")];
  else if (targetCheck.error) lines = [t("daily.targetBad", { error: targetCheck.error })];
  else if (!d.target) lines = [t("daily.targetOk", { name: t("daily.targetMe") })];
  else lines = [t("daily.targetOk", { name: d.targetTitle || d.target }), t("daily.targetNote")];
  if (hint.textContent === lines.join("")) return;
  hint.replaceChildren(...lines.map((l) => {
    const line = el("span", "hint-line", l);
    line.dir = "auto";
    return line;
  }));
}

function renderSendLabel() {
  if (!$("#ai-send").hidden) setText($("#ai-send"), sendLabel());
}

/** "Next report / last report", or what a report being made is doing right now. */
function renderDailyStatus() {
  const box = $("#daily-status");
  // A report shown in the report card isn't repeated here.
  const p = state.dailyRunning && !state.dailyProgress?.inCard ? state.dailyProgress : null;
  if (p) {
    const text = reportStepText(p);
    let line = $(".daily-run", box);
    if (!line) {
      line = el("span", "daily-run");
      const clock = el("span", "ai-clock");
      clock.dir = "ltr";
      clock.setAttribute("aria-hidden", "true");
      line.append(el("span", "daily-run-text"), clock);
      box.replaceChildren(line);
      delete box.dataset.sig;
    }
    setText($(".daily-run-text", line), text);
    setText($(".ai-clock", line), fmtClock(Date.now() - p.startedAt));
    box.hidden = false;
    return;
  }
  const d = state.settings.daily;
  const st = daily.load();
  const lines = [];
  const next = nextReportAt(d, st.lastRun);
  if (next) lines.push(t("daily.next", { when: fmtDate(next) }));
  if (st.lastRun) lines.push(t("daily.last", { when: fmtDate(new Date(st.lastRun)), n: fmtNum(st.lastCount || 0) }));
  const sig = `${lines.join("\n")}|${!!st.lastText}|${getLang()}`;
  if (box.dataset.sig === sig) return; // unchanged: don't make screen readers repeat it
  box.dataset.sig = sig;
  box.replaceChildren(...lines.map((l) => el("span", "", l)));
  if (st.lastText) {
    const view = el("button", "btn btn-link btn-sm", t("daily.view"));
    view.type = "button";
    view.addEventListener("click", () => {
      const last = daily.load();
      if (!last.lastText) return;
      showSummary({ text: last.lastText, source: "daily" });
      $("#report-card").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    box.append(view);
  }
  box.hidden = !lines.length;
}

/** @param scheduleChanged times or days changed: count from now, so an earlier time today doesn't fire at once */
function saveDaily(patch, scheduleChanged = false) {
  const d = { ...state.settings.daily, ...patch };
  if ((patch.enabled && !state.settings.daily.enabled) || scheduleChanged) d.enabledAt = new Date().toISOString();
  state.settings.daily = d;
  saveSettings();
  renderDaily();
}

/** Check a typed destination (@channel, link or ID) and keep it with its name. */
async function setTarget(value) {
  const ref = value.trim();
  targetCheck.error = "";
  if (!ref) {
    saveDaily({ target: "", targetTitle: "" });
    return;
  }
  const parsed = parseChannelRef(ref);
  if (parsed.type === "invalid") {
    targetCheck.error = t("col.invalidRef");
    renderTargetState();
    return;
  }
  const norm = parsed.type === "username" ? `@${parsed.value}` : parsed.value;
  if (norm.toLowerCase() === state.settings.daily.target.toLowerCase()) return renderDaily();
  targetCheck.busy = true;
  renderTargetState();
  try {
    const info = await state.service.resolve(norm);
    targetCheck.busy = false;
    $("#daily-target").value = norm;
    saveDaily({ target: norm, targetTitle: info.title });
  } catch (err) {
    targetCheck.busy = false;
    targetCheck.error = humanError(err);
    renderTargetState();
  }
}

function chooseTarget(ref, title) {
  targetCheck.error = "";
  saveDaily({ target: ref, targetTitle: title });
  $("#picker").close();
}

function initDaily() {
  $("#daily-days").replaceChildren(...ALL_DAYS.map((day) => {
    const b = el("button", "", t(`day.${day}`));
    b.type = "button";
    b.dataset.day = day;
    b.addEventListener("click", () => {
      const cur = scheduleOf(state.settings.daily).days;
      const next = cur.includes(day) ? cur.filter((x) => x !== day) : [...cur, day].sort();
      if (next.length) saveDaily({ days: next }, true); // at least one day stays on
    });
    return b;
  }));
  for (const b of $$("[data-days]")) {
    b.addEventListener("click", () => saveDaily({ days: b.dataset.days === "nosat" ? [0, 1, 2, 3, 4, 5] : [...ALL_DAYS] }, true));
  }
  $("#daily-enabled").addEventListener("change", (e) => saveDaily({ enabled: e.target.checked }));
  $("#daily-style").addEventListener("change", (e) => saveDaily({ style: e.target.value }));
  $("#daily-length").addEventListener("change", (e) => saveDaily({ length: e.target.value }));
  $("#daily-ai").addEventListener("change", (e) => saveDaily({ ai: e.target.checked }));
  $("#daily-send").addEventListener("change", (e) => saveDaily({ send: e.target.checked }));
  $("#daily-excel").addEventListener("change", (e) => saveDaily({ excel: e.target.checked }));
  $("#daily-notify").addEventListener("change", async (e) => {
    const on = e.target.checked && (await allowNotifications());
    e.target.checked = on;
    saveDaily({ notify: on });
  });
  const target = $("#daily-target");
  target.addEventListener("change", () => setTarget(target.value));
  target.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      setTarget(target.value);
    }
  });
  target.addEventListener("input", () => {
    if (!targetCheck.error) return;
    targetCheck.error = "";
    renderTargetState();
  });
  $("#daily-target-pick").addEventListener("click", () => openPicker("target"));
}

let dailyWaitShown = false;
function dailyTick() {
  if (!state.service) return;
  renderDaily();
  const d = state.settings.daily;
  const st = daily.load();
  if (!isDue(d, st.lastRun) || state.dailyRunning) return;
  if (Date.now() - new Date(st.lastAttempt || 0).getTime() < DAILY_RETRY_MS) return;
  if (state.running) {
    if (!dailyWaitShown) toast(t("daily.wait"));
    dailyWaitShown = true;
    return;
  }
  dailyWaitShown = false;
  runDaily(false);
}

/** Put a line right under the first (title) line of a digest. */
function underTitle(text, line) {
  const i = text.indexOf("\n");
  return i < 0 ? `${text}\n${line}` : `${text.slice(0, i)}\n${line}${text.slice(i)}`;
}

/**
 * Make a report: collect the messages of the period, summarize them and send the summary.
 * @param manual "Make report" was pressed (otherwise it's a scheduled report)
 */
async function runDaily(manual) {
  if (state.dailyRunning || (manual && state.aiBusy)) return;
  if (state.running) return toast(t(manual ? "rep.busyCollect" : "daily.wait"), "warn");
  const s = state.settings;
  const st = daily.load();
  const now = new Date();
  if (!s.channels.length) {
    if (!manual) daily.save({ ...st, lastAttempt: now.toISOString() });
    return toast(t("daily.noChannels"), manual ? "warn" : "error");
  }
  const win = manual ? reportPeriod(now) : reportWindow(st.lastRun, now);
  if (win.error) {
    toast(win.error, "warn");
    return $(s.report.period === "custom" ? "#rep-from" : "#rep-run").focus();
  }
  // Messages collected by hand and not saved yet are only replaced when asked to.
  const unsaved = state.run?.source === "collect" && state.records.length > state.exported;
  if (manual && unsaved && !confirm(t("run.confirmNew"))) return;
  const fill = manual || !state.records.length || state.run?.source === "report"; // show these messages in the panel
  // A scheduled report doesn't cover a summary the user is reading or waiting for.
  const inCard = manual || (!state.aiBusy && (!state.summary || state.summary.source === "daily"));
  const sinceLast = !manual || s.report.period !== "custom"; // a report up to now: the next "since the last report" starts here

  const abort = new AbortController();
  state.dailyAbort = abort;
  state.dailyRunning = true;
  state.dailyProgress = { step: "collect", n: s.channels.length, startedAt: Date.now(), inCard };
  if (!manual) daily.save({ ...st, lastAttempt: now.toISOString() });
  const run = {
    start: win.start, end: win.end, mode: "history", keywords: [...s.keywords], excludes: [...s.excludes], options: { ...s.options },
    source: "report", doHistory: true, doLive: false,
  };
  if (fill) newRecords(run);
  const cur = { text: "", source: "daily", busy: true };
  if (inCard) showSummary(cur);
  renderAll();
  renderDaily();
  startTicker();
  try {
    const collector = new Collector(state.service, {
      ...(fill ? collectHandlers(state.run) : {}),
      onLog: (level, msg) => level === "warn" && console.warn(msg),
    });
    state.reportCollector = collector;
    const records = await collector.run({
      channels: [...s.channels], keywords: s.keywords, excludes: s.excludes, options: s.options, start: win.start, end: win.end,
      mode: "history",
    });
    if (fill && state.run === run) {
      run.phase = abort.signal.aborted ? "stopped" : "done";
      run.failed = collector.summary.failed;
      scheduleRender();
    }
    if (abort.signal.aborted) return;
    // The report's own words are in the report's language, so it reads in one direction.
    const lang = reportLang();
    const title = t(manual ? "rep.heading" : "daily.heading", { date: fmtDateIn(lang, now) }, lang);
    const range = fmtRangeIn(lang, win.start, win.end);
    let text;
    let notice = "";
    let meta = range;
    if (s.daily.ai && activeKey() && records.length) {
      const prompt = buildPrompt(records, {
        lang: s.ai.lang, length: s.daily.length, style: s.daily.style, period: range, keywords: s.keywords,
        focus: manual ? $("#ai-focus").value : "",
      });
      const ai = {
        provider: activeProvider(), n: prompt.used, phase: "sending", attempt: 1, of: 1, writing: false, startedAt: Date.now(), phaseAt: Date.now(),
      };
      state.dailyProgress = { ...state.dailyProgress, step: "ai", ai };
      let raf = 0;
      try {
        const res = await summarizeWith(prompt, {
          signal: abort.signal,
          onStatus: (x) => Object.assign(ai, x, { phaseAt: Date.now() }),
          onText: (snapshot) => {
            ai.writing = !!snapshot;
            cur.text = snapshot; // shown while it's being written
            if (!raf && state.summary === cur) raf = requestAnimationFrame(() => ((raf = 0), state.summary === cur && renderSummary()));
          },
        });
        text = `**${title}**\n${range}\n\n${res.text}`;
        meta = `${range} · ${resultMeta(res)}`;
        if (prompt.used < prompt.total) notice = t("ai.truncated", { used: fmtNum(prompt.used), total: fmtNum(prompt.total) });
        if (res.cutShort) notice = [notice, t("ai.cutShort")].filter(Boolean).join(" ");
      } catch (err) {
        if (err instanceof AICancelled) throw err;
        // The report still goes out, as a basic digest that says why.
        const why = String(err.message || err).replace(/[*[\]]/g, "");
        text = underTitle(localDigest(records, { title, range, lang }), t("daily.aiFailed", { error: why }, lang));
      } finally {
        cancelAnimationFrame(raf);
      }
    } else {
      text = localDigest(records, { title, range, lang });
      if (s.daily.ai && !activeKey() && records.length) notice = t(state.demo ? "ai.demoNote" : "ai.localNote");
    }
    if (abort.signal.aborted) return;
    let sendFailed = "";
    if (s.daily.send) {
      state.dailyProgress = { ...state.dailyProgress, step: "send" };
      renderAIStatus();
      renderDailyStatus();
      try {
        await state.service.send(s.daily.target, toTelegramParts(text));
      } catch (err) {
        sendFailed = sendError(err); // keep the report anyway; it can be sent again from the report card
      }
    }
    if (s.daily.excel && records.length) {
      const chans = collector.summary.channels;
      await downloadWorkbook(records, buildMeta(run, chans, collector.summary.failed),
        chans.map((c) => ({ title: c.title, source: c.source })), reportFileName(win.start, win.end), { summary: text });
      if (fill && state.run === run) state.exported = state.records.length;
    }
    if (sinceLast) daily.save({ lastRun: now.toISOString(), lastAttempt: now.toISOString(), lastCount: records.length, lastText: text });
    addHistory({ source: manual ? "report" : "daily", text, count: records.length, period: range });
    if (inCard && (state.summary === cur || !state.aiBusy)) {
      const ok = !notice && !sendFailed && s.daily.send && !state.demo; // only good news: shown in green
      if (sendFailed) notice = [notice, t("ai.sendFailed", { error: sendFailed })].filter(Boolean).join(" ");
      else if (s.daily.send) notice = [notice, state.demo ? t("ai.demoSend") : t("rep.sentTo", { name: targetName() || t("daily.targetMe") })].filter(Boolean).join(" ");
      showSummary({ text, source: "daily", notice, meta, ok, error: !!sendFailed, recs: fill ? state.records : undefined });
    }
    toast(t("daily.done", { n: fmtNum(records.length) }));
    if (sendFailed) toast(t("ai.sendFailed", { error: sendFailed }), "error", 12000);
    if (s.daily.notify) notify(t("notify.daily"), t("notify.dailyBody", { n: fmtNum(records.length) }), "tg-daily");
  } catch (err) {
    if (!(err instanceof AICancelled) && !abort.signal.aborted) {
      const msg = t("daily.failed", { error: humanError(err) });
      if (state.summary === cur) showSummary({ text: "", source: "daily", error: true, notice: msg });
      else toast(msg, "error", 8000);
    }
  } finally {
    if (state.summary === cur && cur.busy) showSummary(null); // cancelled
    state.dailyRunning = false;
    state.dailyProgress = null;
    state.dailyAbort = null;
    state.reportCollector = null;
    renderAll();
    renderDaily();
    renderSummary();
  }
}

// ================================================================ history of summaries
function addHistory(entry) {
  const item = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, at: new Date().toISOString(), ...entry };
  state.history = [item, ...state.history].slice(0, HISTORY_MAX);
  if (!state.demo) historyStore.save(state.history);
  renderHistory();
}

function openHistory() {
  const dlg = $("#history");
  if (!dlg.open) dlg.showModal();
  renderHistory();
}

function renderHistory() {
  const dlg = $("#history");
  if (!dlg.open) return;
  const items = state.history.map((h) => {
    const li = el("li", "history-item");
    li.tabIndex = 0;
    li.setAttribute("role", "button");
    const top = el("div", "history-top");
    const label = { daily: "hist.daily", report: "hist.report" }[h.source] || "hist.manual";
    top.append(el("span", `history-src${h.source === "manual" ? "" : " is-daily"}`, t(label)));
    const when = new Date(h.at);
    if (!isNaN(when)) top.append(el("span", "", fmtDate(when)));
    if (h.count) top.append(el("span", "", t("hist.count", { n: fmtNum(h.count) })));
    const first = toPlain(h.text).split("\n").map((l) => l.trim()).find(Boolean) || "";
    const line = el("div", "history-line", first);
    line.dir = "auto";
    li.append(top, line);
    const open = () => {
      dlg.close();
      showSummary({ text: h.text, source: h.source === "manual" ? "history" : "daily", meta: h.period || "" });
      $("#report-card").scrollIntoView({ behavior: "smooth", block: "start" });
    };
    li.addEventListener("click", open);
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
    return li;
  });
  $("#history-list").replaceChildren(...(items.length ? items : [el("li", "picker-empty", t("hist.empty"))]));
  $("#history-note").textContent = t("hist.note", { n: fmtNum(HISTORY_MAX) });
  $("#history-clear").disabled = !state.history.length;
}

function initHistory() {
  $("#history-clear").addEventListener("click", () => {
    if (!confirm(t("hist.clearConfirm"))) return;
    state.history = [];
    if (!state.demo) historyStore.clear();
    renderHistory();
    toast(t("hist.cleared"));
  });
}

// ================================================================ browser notifications
const canNotify = () => "Notification" in window;
const notifyAllowed = () => canNotify() && Notification.permission === "granted";

/** Ask once (after a click). True when the browser will show notifications. */
async function allowNotifications() {
  if (!canNotify()) {
    toast(t("notify.unsupported"), "warn");
    return false;
  }
  let perm = Notification.permission;
  if (perm === "default") {
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = "denied";
    }
  }
  if (perm !== "granted") toast(t("notify.blocked"), "warn", 10000);
  return perm === "granted";
}

/** A system notification - only while the page is out of sight (otherwise the page shows it). */
function notify(title, body, tag) {
  if (!notifyAllowed() || document.visibilityState === "visible") return;
  try {
    const n = new Notification(title, { body, tag, lang: getLang(), dir: "auto" });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    /* some mobile browsers only show notifications from a service worker */
  }
}

const excerpt = (text, max = 160) => {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

// New live messages are announced together, at most every few seconds.
const liveQueue = [];
let liveTimer = 0;
function queueLiveNotice(rec) {
  if (!state.settings.notify?.live || document.visibilityState === "visible") return;
  liveQueue.push(rec);
  if (!liveTimer) liveTimer = setTimeout(flushLiveNotices, NOTIFY_EVERY_MS);
}
function flushLiveNotices() {
  liveTimer = 0;
  const recs = liveQueue.splice(0);
  if (recs.length === 1) notify(recs[0].channelTitle, excerpt(recs[0].text), "tg-live");
  else if (recs.length) {
    const names = [...new Set(recs.map((r) => r.channelTitle))];
    const list = names.slice(0, 3).join(", ") + (names.length > 3 ? "…" : "");
    notify(t("notify.many", { n: fmtNum(recs.length) }), t("notify.manyBody", { list }), "tg-live");
  }
}

// ================================================================ channel picker
/** mode "channels": add/remove channels to collect from; "target": choose where summaries are sent. */
async function openPicker(mode = "channels") {
  state.pickerMode = mode;
  const dlg = $("#picker");
  renderPickerHead();
  $("#picker-search").value = "";
  if (!dlg.open) dlg.showModal();
  if (!state.dialogs) {
    $("#picker-list").replaceChildren(el("li", "picker-empty", t("picker.loading")));
    try {
      state.dialogs = await state.service.dialogs();
    } catch (err) {
      $("#picker-list").replaceChildren(el("li", "picker-empty", t("picker.failed", { error: humanError(err) })));
      return;
    }
  }
  renderPicker();
  if (!matchMedia("(pointer: coarse)").matches) $("#picker-search").focus();
}

function renderPickerHead() {
  const target = state.pickerMode === "target";
  $("#picker-title").textContent = t(target ? "picker.targetTitle" : "picker.title");
  $("#picker-foot").textContent = t(target ? "picker.targetFooter" : "picker.footer");
}

function pickerItem({ title, sub, mark, current, onPick, icon }) {
  const li = el("li", `picker-item${current ? " is-current" : ""}`);
  li.tabIndex = 0;
  li.setAttribute("role", "button");
  const info = el("div");
  const name = el("div", "picker-name", title);
  name.dir = "auto";
  info.append(name);
  if (sub) info.append(el("div", "picker-sub", sub));
  li.append(avatar(icon || title), info, el("span", "added", mark || ""));
  li.addEventListener("click", onPick);
  li.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onPick();
    }
  });
  return li;
}

function renderPicker() {
  if (!$("#picker").open) return;
  renderPickerHead();
  if (!state.dialogs) return;
  const q = normalizeText($("#picker-search").value.trim());
  const s = state.settings;
  const target = state.pickerMode === "target";
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const has = (ref) => s.channels.some((r) => same(r, ref));
  const items = [];
  if (target && (!q || normalizeText(t("daily.targetMe")).includes(q))) {
    const current = !s.daily.target;
    items.push(pickerItem({ title: t("daily.targetMe"), icon: "★", current, mark: current ? "✓" : "", onPick: () => chooseTarget("", "") }));
  }
  for (const d of state.dialogs) {
    if (q && !normalizeText(d.title).includes(q) && !d.username.toLowerCase().includes(q)) continue;
    const ref = d.username ? `@${d.username}` : d.id;
    const sub = [t(`picker.${d.kind}`), d.username ? `@${d.username}` : t("picker.private"),
      d.members ? t("picker.members", { n: fmtNum(d.members) }) : null].filter(Boolean).join(" · ");
    if (target) {
      const current = !!s.daily.target && same(s.daily.target, ref);
      items.push(pickerItem({ title: d.title, sub, current, mark: current ? "✓" : "", onPick: () => chooseTarget(ref, d.title) }));
      continue;
    }
    items.push(pickerItem({
      title: d.title, sub, mark: has(ref) ? t("picker.added") : "",
      onPick: () => {
        if (has(ref)) s.channels = s.channels.filter((r) => !same(r, ref));
        else {
          s.channels.push(ref);
          if (!d.username) s.labels = { ...(s.labels || {}), [ref]: d.title };
        }
        saveSettings();
        renderSetup();
        renderPicker();
      },
    }));
  }
  $("#picker-list").replaceChildren(...(items.length ? items : [el("li", "picker-empty", t("picker.none"))]));
}

// ================================================================ boot
function init() {
  applyStatic();
  refreshFormats();
  initTheme();
  initLanguage();
  initAuth();
  initSetup();
  initResults();
  initAI();
  initDaily();
  initHistory();
  $("#picker-search").addEventListener("input", renderPicker);

  window.addEventListener("beforeunload", (e) => {
    if (state.running || state.aiBusy || state.dailyRunning || state.records.length > state.exported) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  if (location.hash === "#demo") return startDemo();
  const tab = tabLogin.load();
  if (tab?.session) {
    fillCredForm(tab);
    login(tab, { returnStep: "credentials" });
  } else if (vault.exists()) {
    showStep("unlock");
  } else {
    showStep("credentials");
  }
}

init();
