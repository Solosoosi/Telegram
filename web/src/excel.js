// Excel report built in the browser - same layout as the Python version:
// Summary, All Messages, and one sheet per channel (+ an AI Summary sheet when there is one).
// Labels follow the interface language; Hebrew workbooks open right-to-left.
import { getLang, isRTL, t } from "./i18n.js";
import { digestLines, textDirection, tokensToPlain as toPlain } from "./digest.js";

const MAX_CELL = 32767;
const ILLEGAL = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;
const SAFE_LINK = /^(https?|tg):\/\//i;
const HEADER_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } };
const HEADER_FONT = { bold: true, color: { argb: "FFFFFFFF" } };
const LINK_FONT = { color: { argb: "FF0563C1" }, underline: true };

export const COLUMNS = [
  ["xl.channel", 24],
  ["xl.username", 20],
  ["xl.posted", 20],
  ["xl.sender", 22],
  ["xl.forwarded", 22],
  ["xl.text", 70],
  ["xl.links", 45],
  ["xl.keywords", 20],
  ["xl.link", 36],
  ["xl.source", 30],
  ["xl.id", 11],
  ["xl.via", 13],
];

export function clean(value, lang = getLang()) {
  let v = String(value ?? "").replace(ILLEGAL, "");
  if (v.length > MAX_CELL) v = v.slice(0, MAX_CELL - 15) + t("xl.truncated", {}, lang);
  return v;
}

export function safeSheetName(name, used) {
  const base = (String(name || "Channel").replace(/[[\]:*?/\\]/g, "_").replace(/^[' ]+|[' ]+$/g, "") || "Channel").slice(0, 31);
  let candidate = base;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    candidate = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Excel has no time zones: store the wall-clock time of the viewer's zone. */
export function excelLocalDate(d) {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000);
}

export function timeZoneLabel() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  } catch {
    return "local time";
  }
}

function link(cell, url, label) {
  const text = clean(label ?? url);
  if (url && SAFE_LINK.test(url)) {
    cell.value = { text, hyperlink: url };
    cell.font = LINK_FONT;
  } else {
    cell.value = text;
  }
}

function header(ws, titles, widths, rtl) {
  ws.addRow(titles);
  ws.columns.forEach((col, i) => (col.width = widths[i]));
  ws.getRow(1).eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
    c.alignment = { vertical: "middle" };
  });
  ws.views = [{ state: "frozen", ySplit: 1, rightToLeft: rtl }];
}

function messagesSheet(wb, name, records, tz, lang) {
  const ws = wb.addWorksheet(name);
  header(ws, COLUMNS.map(([key]) => t(key, { tz }, lang)), COLUMNS.map(([, w]) => w), isRTL(lang));
  records.forEach((r, i) => {
    const row = ws.getRow(i + 2);
    const set = (col, v) => (row.getCell(col).value = clean(v));
    set(1, r.channelTitle);
    set(2, r.channelUsername);
    const posted = row.getCell(3);
    posted.value = excelLocalDate(r.postedAt);
    posted.numFmt = "yyyy-mm-dd hh:mm:ss";
    set(4, r.sender);
    set(5, r.forwardedFrom);
    set(6, r.text);
    if (r.links.length === 1) link(row.getCell(7), r.links[0]);
    else set(7, r.links.join("\n"));
    set(8, r.matchedKeywords.join(", "));
    link(row.getCell(9), r.messageLink);
    link(row.getCell(10), r.source.startsWith("https://") ? r.source : "", r.source);
    row.getCell(11).value = r.messageId;
    set(12, t(`xl.${r.collectedVia}`, {}, lang));
    row.eachCell({ includeEmpty: true }, (c, col) => {
      c.alignment = { vertical: "top", wrapText: [6, 7, 8].includes(col) };
    });
  });
  if (records.length) ws.autoFilter = { from: "A1", to: { row: records.length + 1, column: COLUMNS.length } };
}

/**
 * @param records   report rows (see core.buildRecord)
 * @param meta      ordered [label, value] pairs for the Summary sheet
 * @param channels  [{title, source}] in the order they were requested (keeps empty channels visible)
 * @param {{lang?:string, summary?:string}} opts  summary: AI digest text, adds an AI Summary sheet
 */
export async function buildWorkbook(ExcelJS, records, meta, channels = [], { lang = getLang(), summary = "" } = {}) {
  const tz = timeZoneLabel();
  const rtl = isRTL(lang);
  const L = (key, p) => t(key, p, lang);
  const sorted = [...records].sort((a, b) => a.postedAt - b.postedAt || a.channelTitle.localeCompare(b.channelTitle) || a.messageId - b.messageId);
  const groups = new Map();
  for (const c of channels) groups.set(`${c.title}\u0000${c.source}`, { title: c.title, source: c.source, rows: [] });
  for (const r of sorted) {
    const k = `${r.channelTitle}\u0000${r.source}`;
    if (!groups.has(k)) groups.set(k, { title: r.channelTitle, source: r.source, rows: [] });
    groups.get(k).rows.push(r);
  }

  const wb = new ExcelJS.Workbook();
  wb.creator = L("app.title");
  wb.created = new Date();

  const names = { summary: L("xl.summary"), all: L("xl.all"), ai: L("xl.ai") };
  const s = wb.addWorksheet(names.summary, { views: [{ rightToLeft: rtl }] });
  s.columns = [{ width: 28 }, { width: 60 }, { width: 16 }];
  s.getCell("A1").value = L("xl.title");
  s.getCell("A1").font = { bold: true, size: 14 };
  let row = 3;
  const extra = summary ? [[L("meta.aiSummary"), L("meta.aiSee", { sheet: names.ai })]] : [];
  for (const [label, value] of [...meta, ...extra, [L("xl.total"), sorted.length]]) {
    s.getCell(row, 1).value = label;
    s.getCell(row, 1).font = { bold: true };
    s.getCell(row, 2).value = typeof value === "number" ? value : clean(value, lang);
    s.getCell(row, 2).alignment = { wrapText: true, vertical: "top" };
    row++;
  }
  row++;
  [L("xl.channel"), L("xl.source"), L("xl.messages")].forEach((h, i) => {
    const c = s.getCell(row, i + 1);
    c.value = h;
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });
  for (const g of groups.values()) {
    row++;
    s.getCell(row, 1).value = clean(g.title);
    link(s.getCell(row, 2), g.source.startsWith("https://") ? g.source : "", g.source);
    s.getCell(row, 3).value = g.rows.length;
  }

  const used = new Set([names.summary, names.all].map((n) => n.toLowerCase()));
  if (summary) {
    used.add(names.ai.toLowerCase());
    // The summary sheet follows the summary's own language (it can differ from the app's).
    const dir = textDirection(summary);
    const a = wb.addWorksheet(names.ai, { views: [{ rightToLeft: dir === "rtl" }] });
    a.columns = [{ width: 110 }];
    a.getCell("A1").value = names.ai;
    a.getCell("A1").font = { bold: true, size: 14 };
    digestLines(summary).forEach((toks, i) => {
      const c = a.getCell(i + 3, 1);
      c.value = clean(toPlain(toks), lang);
      c.alignment = { wrapText: true, vertical: "top", readingOrder: dir };
      if (toks.length && toks.every((tok) => tok.bold)) c.font = { bold: true };
    });
  }
  messagesSheet(wb, names.all, sorted, tz, lang);
  for (const g of groups.values()) messagesSheet(wb, safeSheetName(g.title, used), g.rows, tz, lang);
  return wb;
}

export function reportFileName(start, end, now = new Date()) {
  const d = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  const t = `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
  return `telegram_${d(start)}_to_${d(end)}_${d(now)}_${t}.xlsx`;
}

/** Build the workbook and trigger a browser download. */
export async function downloadWorkbook(records, meta, channels, fileName, opts = {}) {
  const ExcelJS = (await import("exceljs")).default;
  const wb = await buildWorkbook(ExcelJS, records, meta, channels, opts);
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
