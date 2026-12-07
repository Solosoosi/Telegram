import "./style.css";
import {
  AICancelled, buildPrompt, costUSD, estimateTokens, GEMINI_DEFAULT_MODEL, listGeminiModels, MAX_POST_CHARS, pickGeminiModel, summarize,
} from "./ai.js";
import { Collector, humanError } from "./collector.js";
import { KeywordMatcher, normalizeText, parseChannelRef } from "./core.js";
import { isDue, nextReportAt, reportWindow } from "./daily.js";
import { DemoService } from "./demo.js";
import { digestLines, localDigest, toPlain, toTelegramParts } from "./digest.js";
import { downloadWorkbook, reportFileName, timeZoneLabel } from "./excel.js";
import { applyStatic, getLang, locale, setLang, t } from "./i18n.js";
import {
  credentialsFileText, dailyStore, normalizePhone, parseCredentialsFile, settingsStore, tabLogin, validateCredentials, vault,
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
  aiScope: "all",
  aiBusy: false,
  aiAbort: null,
  summary: null, // {text, source:'manual'|'daily', notice, meta}
  dailyRunning: false,
  dailyMem: {}, // demo mode keeps the daily-report state in memory
  dailyTimer: null,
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
    mode: "both",
  };
  state.settings.daily = { ...state.settings.daily, enabled: false };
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
  let hint = s.keywords.length ? t(s.options.match === "all" ? "setup.hintAll" : "setup.hintAny") : t("setup.hintNone");
  if (s.options.wholeWord && s.keywords.some((k) => /[א-ת]/.test(k))) hint += " " + t("setup.hintHebrew");
  $("#keyword-hint").textContent = hint;
  for (const b of $$("[data-match]")) b.setAttribute("aria-checked", String(b.dataset.match === s.options.match));
  for (const b of $$("[data-mode]")) b.setAttribute("aria-checked", String(b.dataset.mode === s.mode));
  $("#opt-case").checked = s.options.caseSensitive;
  $("#opt-word").checked = s.options.wholeWord;
  $("#opt-links").checked = s.options.searchInLinks;
  $("#tz-label").textContent = timeZoneLabel();
  updateModeHint();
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
  $("#keyword-add").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#keyword-input");
    const s = state.settings;
    for (const kw of input.value.split(/[,\n]+/).map((k) => k.trim()).filter(Boolean)) {
      if (!s.keywords.includes(kw)) s.keywords.push(kw);
    }
    input.value = "";
    saveSettings();
    renderSetup();
  });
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
  const opt = { "#opt-case": "caseSensitive", "#opt-word": "wholeWord", "#opt-links": "searchInLinks" };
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
  $("#start").addEventListener("input", updateModeHint);
  $("#end").addEventListener("input", updateModeHint);
  $("#run-btn").addEventListener("click", startRun);
  $("#stop-btn").addEventListener("click", () => {
    state.collector?.stop();
    state.stopping = true;
    setRunning(true);
  });
  $("#logout-btn").addEventListener("click", logout);
  $("#browse-btn").addEventListener("click", openPicker);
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

  state.records = [];
  state.newKeys.clear();
  state.selected.clear();
  state.channels.clear();
  state.exported = 0;
  state.visible = PAGE;
  if (state.summary?.source === "manual") state.summary = null;
  state.run = { start, end, mode: s.mode, keywords: [...s.keywords], options: { ...s.options }, failed: [] };
  state.run.highlighter = new KeywordMatcher(state.run.keywords, state.run.options).highlighter;
  $("#run-panel").hidden = false;
  setRunning(true);
  renderAll();
  renderSummary();

  const collector = new Collector(state.service, {
    onStatus: (st) => {
      state.run.phase = st.phase;
      state.run.until = st.until;
      scheduleRender();
    },
    onChannel: (ch) => {
      state.channels.set(ch.peerId || `ref:${ch.ref}`, { ...ch });
      scheduleRender();
    },
    onRecord: (rec) => {
      state.records.push(rec);
      if (rec.collectedVia === "Live") state.newKeys.add(rec.key);
      scheduleRender();
    },
    onLog: (level, msg) => toast(msg, level === "warn" ? "warn" : "info"),
  });
  state.collector = collector;
  try {
    await collector.run({ channels: [...s.channels], keywords: s.keywords, options: s.options, start, end, mode: s.mode, pollSeconds: s.pollSeconds });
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
  renderStats();
  renderProgress();
  renderFilterOptions();
  renderResults();
  renderAIControls();
  $("#export-btn").disabled = !state.records.length;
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

function messageEl(rec, regex) {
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

function filteredRecords() {
  const q = normalizeText($("#search").value.trim());
  const ch = $("#channel-filter").value;
  let list = state.records;
  if (ch) list = list.filter((r) => r.channelId === ch);
  if (q) {
    list = list.filter((r) =>
      normalizeText(r.text).includes(q) || normalizeText(r.channelTitle).includes(q) ||
      normalizeText(r.sender).includes(q) || r.links.some((l) => l.toLowerCase().includes(q)));
  }
  return [...list].sort((a, b) => b.postedAt - a.postedAt || b.messageId - a.messageId);
}

function renderResults() {
  const list = filteredRecords();
  const regex = state.run?.highlighter || null;
  const shown = list.slice(0, state.visible);
  $("#results-list").replaceChildren(...shown.map((r) => messageEl(r, regex)));
  state.newKeys.clear();
  $("#empty-state").hidden = state.records.length > 0;
  $("#more-btn").hidden = list.length <= shown.length;
  $("#more-btn").textContent = t("res.more", { n: fmtNum(list.length - shown.length) });
  const total = state.records.length;
  $("#results-meta").textContent = !total ? "" :
    list.length === total ? t("res.showing", { shown: fmtNum(shown.length), total: fmtNum(total) }) :
    t("res.matching", { n: fmtNum(list.length), total: fmtNum(total) });
  renderSelectionBar();
}

function renderSelectionBar() {
  // Forget selected messages that no longer exist (e.g. after a new run).
  $("#sel-bar").hidden = !state.records.length;
  $("#sel-count").textContent = state.selected.size ? t("res.selected", { n: fmtNum(state.selected.size) }) : "";
  $("#sel-clear").hidden = !state.selected.size;
}

function onSelectionChanged() {
  if (state.selected.size && state.aiScope === "all" && !onSelectionChanged.touched) state.aiScope = "selected";
  if (!state.selected.size) state.aiScope = "all";
  renderSelectionBar();
  renderAIControls();
}

function initResults() {
  let timer;
  $("#search").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.visible = PAGE;
      renderResults();
      renderAIControls();
    }, 150);
  });
  $("#channel-filter").addEventListener("change", () => {
    state.visible = PAGE;
    renderResults();
    renderAIControls();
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
    [t("meta.match"), t("meta.matchText", {
      match: t(o.match === "all" ? "setup.all" : "setup.any"),
      cs: yn(o.caseSensitive), ww: yn(o.wholeWord), links: yn(o.searchInLinks),
    })],
  ];
}

async function exportExcel() {
  const run = state.run;
  if (!run || !state.records.length) return;
  const btn = $("#export-btn");
  btn.disabled = true;
  try {
    const chans = [...state.channels.values()].filter((c) => !c.failed);
    const failed = [...state.channels.values()].filter((c) => c.failed).map((c) => c.ref);
    const meta = buildMeta(run, chans, failed);
    if (state.running) meta.push([t("meta.note"), t("meta.running")]);
    const count = state.records.length;
    const summary = state.summary?.source === "manual" ? state.summary.text : "";
    await downloadWorkbook(state.records, meta, chans.map((c) => ({ title: c.title, source: c.source })),
      reportFileName(run.start, run.end), { summary });
    state.exported = count;
    toast(t("export.done", { n: fmtNum(count) }));
  } catch (err) {
    toast(t("export.failed", { error: err.message || err }), "error");
  } finally {
    btn.disabled = !state.records.length;
  }
}

// ================================================================ AI summary
function scopeRecords() {
  if (state.aiScope === "selected" && state.selected.size) return state.records.filter((r) => state.selected.has(r.key));
  return filteredRecords();
}

let estimateKey = "";
function renderAIControls() {
  const card = $("#ai-card");
  card.hidden = !state.records.length && !state.summary;
  if (card.hidden) return;
  const [selBtn, allBtn] = $$("[data-scope]");
  const shownCount = filteredRecords().length;
  selBtn.textContent = t("ai.scopeSelected", { n: fmtNum(state.selected.size) });
  allBtn.textContent = t("ai.scopeAll", { n: fmtNum(shownCount) });
  selBtn.disabled = !state.selected.size || state.aiBusy;
  allBtn.disabled = state.aiBusy;
  if (state.aiScope === "selected" && !state.selected.size) state.aiScope = "all";
  selBtn.setAttribute("aria-checked", String(state.aiScope === "selected"));
  allBtn.setAttribute("aria-checked", String(state.aiScope === "all"));
  $("#ai-lang").value = state.settings.ai.lang;
  $("#ai-length").value = state.settings.ai.length;
  $("#ai-run").hidden = state.aiBusy;
  $("#ai-cancel").hidden = !state.aiBusy;
  for (const e of [$("#ai-lang"), $("#ai-length"), $("#ai-focus")]) e.disabled = state.aiBusy;

  // Cost estimate (cheap: character counts only).
  const recs = scopeRecords();
  const provider = activeProvider();
  $("#ai-provider").textContent = t("ai.using", { provider: providerName(provider) });
  const key = `${getLang()}:${state.aiScope}:${recs.length}:${recs[0]?.key || ""}:${provider}:${!!activeKey()}`;
  if (key === estimateKey) return;
  estimateKey = key;
  if (!recs.length || (!activeKey() && state.demo)) {
    $("#ai-estimate").textContent = "";
    return;
  }
  let sample = "";
  let chars = 0;
  for (const r of recs) {
    const len = Math.min(r.text.length, MAX_POST_CHARS) + 160;
    chars += len;
    if (sample.length < 20000) sample += r.text.slice(0, 400);
  }
  // Scale the token count of a sample to the whole input.
  const tokens = Math.ceil(estimateTokens(sample) * (chars / Math.max(1, sample.length)) * 0.9) + 900;
  const shown = fmtNum(Math.round(tokens / 100) * 100);
  $("#ai-estimate").textContent = provider === "gemini"
    ? t("ai.estimateFree", { tokens: shown })
    : t("ai.estimate", { tokens: shown, cost: costUSD(tokens, 2000).toFixed(2) });
}

// ---- providers & keys
const providerName = (p) => (p === "gemini" ? "Gemini" : "Claude");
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
  return summarize({ provider, apiKey: activeKey(), model: provider === "gemini" ? geminiModel() : undefined, prompt, ...extra });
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
    line.dir = "auto";
    return line;
  });
  node.replaceChildren(...blocks);
}

function renderSummary() {
  const s = state.summary;
  const out = $("#ai-output");
  renderAIControls();
  if (!s) {
    out.hidden = true;
    return;
  }
  out.hidden = false;
  out.classList.toggle("is-busy", !!s.busy);
  if (s.busy && !s.text) $("#ai-text").replaceChildren(el("div", "ai-wait", t("ai.generating")));
  else renderDigestInto($("#ai-text"), s.text);
  const notice = typeof s.notice === "function" ? s.notice() : s.notice;
  $("#ai-notice").textContent = notice || "";
  $("#ai-notice").hidden = !notice;
  $("#ai-notice").classList.toggle("is-error", !!s.error);
  $("#ai-meta").textContent = typeof s.meta === "function" ? s.meta() : s.meta || "";
  const done = !s.busy && !!s.text && !s.error;
  $("#ai-copy").hidden = !done;
  $("#ai-send").hidden = !done;
  $("#ai-close").hidden = !!s.busy;
}

function showSummary(s) {
  state.summary = s;
  renderSummary();
}

async function runSummary() {
  if (state.aiBusy) return;
  const recs = scopeRecords();
  if (!recs.length) return toast(t("ai.nothing"), "warn");
  const s = state.settings;
  s.ai = { ...s.ai, lang: $("#ai-lang").value, length: $("#ai-length").value };
  saveSettings();
  const times = recs.map((r) => r.postedAt.getTime());
  const period = fmtRange(new Date(Math.min(...times)), new Date(Math.max(...times)));
  const opts = { lang: s.ai.lang, length: s.ai.length, focus: $("#ai-focus").value, period, keywords: state.run?.keywords || [] };

  if (!activeKey()) {
    if (!state.demo) {
      toast(t("ai.noKey"), "warn");
      return openAISettings();
    }
    // Demo without a key: show a sample digest built locally.
    showSummary({ text: localDigest(recs, { title: t("digest.title", { range: period }), range: period }), source: "manual",
      notice: () => t("ai.demoNote") });
    return;
  }

  const prompt = buildPrompt(recs, opts);
  const abort = new AbortController();
  state.aiAbort = abort;
  state.aiBusy = true;
  const notes = [];
  if (prompt.used < prompt.total) notes.push(t("ai.truncated", { used: fmtNum(prompt.used), total: fmtNum(prompt.total) }));
  showSummary({ text: "", source: "manual", busy: true, notice: notes.join(" ") });
  let raf = 0;
  try {
    const res = await summarizeWith(prompt, {
      signal: abort.signal,
      onText: (snapshot) => {
        state.summary.text = snapshot;
        if (!raf) raf = requestAnimationFrame(() => ((raf = 0), renderSummary()));
      },
    });
    if (res.cutShort) notes.push(t("ai.cutShort"));
    const meta = () => resultMeta(res);
    showSummary({ text: res.text, source: "manual", notice: notes.join(" "), meta });
  } catch (err) {
    if (err instanceof AICancelled) showSummary(state.summary?.text ? { ...state.summary, busy: false } : null);
    else showSummary({ text: "", source: "manual", error: true, notice: err.message || String(err) });
  } finally {
    cancelAnimationFrame(raf);
    state.aiBusy = false;
    state.aiAbort = null;
    renderSummary();
  }
}

async function sendSummaryToTelegram() {
  const text = state.summary?.text;
  if (!text) return;
  const btn = $("#ai-send");
  btn.disabled = true;
  try {
    await state.service.sendToSaved(toTelegramParts(text));
    toast(t(state.demo ? "ai.demoSend" : "ai.sent"));
  } catch (err) {
    toast(t("ai.sendFailed", { error: humanError(err) }), "error");
  } finally {
    btn.disabled = false;
  }
}

function initAI() {
  for (const b of $$("[data-scope]")) {
    b.addEventListener("click", () => {
      state.aiScope = b.dataset.scope;
      onSelectionChanged.touched = true;
      renderAIControls();
    });
  }
  for (const id of ["#ai-lang", "#ai-length"]) {
    $(id).addEventListener("change", () => {
      state.settings.ai = { ...state.settings.ai, lang: $("#ai-lang").value, length: $("#ai-length").value };
      saveSettings();
    });
  }
  $("#ai-run").addEventListener("click", runSummary);
  $("#ai-focus").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runSummary();
  });
  $("#ai-cancel").addEventListener("click", () => state.aiAbort?.abort());
  $("#ai-copy").addEventListener("click", () => copyText(toPlain(state.summary?.text || ""), t("ai.copied")));
  $("#ai-send").addEventListener("click", sendSummaryToTelegram);
  $("#ai-close").addEventListener("click", () => showSummary(null));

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
  estimateKey = "";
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

function renderDaily() {
  const d = state.settings.daily;
  $("#daily-enabled").checked = d.enabled;
  $("#daily-fields").hidden = !d.enabled;
  $("#daily-time").value = d.time;
  $("#daily-ai").checked = d.ai;
  $("#daily-send").checked = d.send;
  $("#daily-excel").checked = d.excel;
  const st = daily.load();
  const lines = [];
  if (state.dailyRunning) lines.push(t("daily.running"));
  else {
    const next = nextReportAt(d, st.lastRun);
    if (next) lines.push(t("daily.next", { when: fmtDate(next) }));
    if (st.lastRun) lines.push(t("daily.last", { when: fmtDate(new Date(st.lastRun)), n: fmtNum(st.lastCount || 0) }));
  }
  const status = $("#daily-status");
  status.replaceChildren(...lines.map((l) => el("span", "", l)));
  if (st.lastText && !state.dailyRunning) {
    const view = el("button", "btn btn-link btn-sm", t("daily.view"));
    view.type = "button";
    view.addEventListener("click", () => {
      showSummary({ text: st.lastText, source: "daily" });
      $("#ai-card").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    status.append(view);
  }
  status.hidden = !lines.length;
  $("#daily-now").disabled = state.dailyRunning || state.running;
}

function saveDaily(patch) {
  const d = { ...state.settings.daily, ...patch };
  if (patch.enabled && !state.settings.daily.enabled) d.enabledAt = new Date().toISOString();
  state.settings.daily = d;
  saveSettings();
  renderDaily();
}

function initDaily() {
  $("#daily-enabled").addEventListener("change", (e) => saveDaily({ enabled: e.target.checked }));
  $("#daily-time").addEventListener("change", (e) => {
    if (/^\d{2}:\d{2}$/.test(e.target.value)) saveDaily({ time: e.target.value, enabledAt: new Date().toISOString() });
  });
  $("#daily-ai").addEventListener("change", (e) => saveDaily({ ai: e.target.checked }));
  $("#daily-send").addEventListener("change", (e) => saveDaily({ send: e.target.checked }));
  $("#daily-excel").addEventListener("change", (e) => saveDaily({ excel: e.target.checked }));
  $("#daily-now").addEventListener("click", () => runDaily(true));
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

async function runDaily(manual) {
  if (state.dailyRunning) return;
  if (state.running) return toast(t("daily.wait"), "warn");
  const s = state.settings;
  const st = daily.load();
  const now = new Date();
  if (!s.channels.length) {
    daily.save({ ...st, lastAttempt: now.toISOString() });
    return toast(t("daily.noChannels"), manual ? "warn" : "error");
  }
  const win = reportWindow(st.lastRun, now);
  state.dailyRunning = true;
  daily.save({ ...st, lastAttempt: now.toISOString() });
  renderDaily();
  try {
    const collector = new Collector(state.service, { onLog: (level, msg) => level === "warn" && console.warn(msg) });
    const records = await collector.run({
      channels: [...s.channels], keywords: s.keywords, options: s.options, start: win.start, end: win.end, mode: "history",
    });
    const title = t("daily.heading", { date: fmtDate(now) });
    const range = fmtRange(win.start, win.end);
    let text;
    let notice = "";
    if (s.daily.ai && activeKey() && records.length) {
      const prompt = buildPrompt(records, { lang: s.ai.lang, length: s.ai.length, period: range, keywords: s.keywords });
      const res = await summarizeWith(prompt);
      text = `**${title}**\n${range}\n\n${res.text}`;
      if (prompt.used < prompt.total) notice = t("ai.truncated", { used: fmtNum(prompt.used), total: fmtNum(prompt.total) });
    } else {
      text = localDigest(records, { title, range });
      if (s.daily.ai && !activeKey() && records.length) notice = t("ai.localNote");
    }
    if (s.daily.send) await state.service.sendToSaved(toTelegramParts(text));
    if (s.daily.excel && records.length) {
      const run = { start: win.start, end: win.end, mode: "history", keywords: s.keywords, options: s.options, doHistory: true, doLive: false };
      const chans = collector.summary.channels;
      await downloadWorkbook(records, buildMeta(run, chans, collector.summary.failed),
        chans.map((c) => ({ title: c.title, source: c.source })), reportFileName(win.start, win.end), { summary: text });
    }
    daily.save({ lastRun: now.toISOString(), lastAttempt: now.toISOString(), lastCount: records.length, lastText: text });
    showSummary({ text, source: "daily", notice });
    toast(t("daily.done", { n: fmtNum(records.length) }) + (s.daily.send && state.demo ? " " + t("ai.demoSend") : ""));
  } catch (err) {
    toast(t("daily.failed", { error: humanError(err) }), "error", 8000);
  } finally {
    state.dailyRunning = false;
    renderDaily();
  }
}

// ================================================================ channel picker
async function openPicker() {
  const dlg = $("#picker");
  dlg.showModal();
  $("#picker-search").value = "";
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
  $("#picker-search").focus();
}

function renderPicker() {
  if (!state.dialogs || !$("#picker").open) return;
  const q = normalizeText($("#picker-search").value.trim());
  const s = state.settings;
  const has = (ref) => s.channels.some((r) => r.toLowerCase() === ref.toLowerCase());
  const items = state.dialogs
    .filter((d) => !q || normalizeText(d.title).includes(q) || d.username.toLowerCase().includes(q))
    .map((d) => {
      const ref = d.username ? `@${d.username}` : d.id;
      const li = el("li", "picker-item");
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      const info = el("div");
      const sub = [t(`picker.${d.kind}`), d.username ? `@${d.username}` : t("picker.private"),
        d.members ? t("picker.members", { n: fmtNum(d.members) }) : null].filter(Boolean).join(" · ");
      const name = el("div", "picker-name", d.title);
      name.dir = "auto";
      info.append(name, el("div", "picker-sub", sub));
      li.append(avatar(d.title), info, el("span", "added", has(ref) ? t("picker.added") : ""));
      const toggle = () => {
        if (has(ref)) s.channels = s.channels.filter((r) => r.toLowerCase() !== ref.toLowerCase());
        else {
          s.channels.push(ref);
          if (!d.username) s.labels = { ...(s.labels || {}), [ref]: d.title };
        }
        saveSettings();
        renderSetup();
        renderPicker();
      };
      li.addEventListener("click", toggle);
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle();
        }
      });
      return li;
    });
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
  $("#picker-search").addEventListener("input", renderPicker);

  window.addEventListener("beforeunload", (e) => {
    if (state.running || state.aiBusy || state.records.length > state.exported) {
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
