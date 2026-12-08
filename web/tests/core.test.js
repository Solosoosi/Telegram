import { beforeEach, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { setLang } from "../src/i18n.js";
import { Collector } from "../src/collector.js";
import { buildRecord, collapseRepeats, extractLinks, KeywordMatcher, messageLink, parseChannelRef, repeatKey } from "../src/core.js";
import { DemoService } from "../src/demo.js";
import { buildWorkbook, excelLocalDate, safeSheetName } from "../src/excel.js";
import { credentialsFileText, decryptJSON, encryptJSON, mergeSettings, parseCredentialsFile, validateCredentials } from "../src/storage.js";

// These tests check the English texts; Hebrew has its own tests (hebrew.test.js).
beforeEach(() => setLang("en", { persist: false }));

const channel = (username = "newschan", id = 1234567890, title = "News Channel") => ({
  entity: { className: "Channel", id, title, username },
  peerId: `-100${id}`,
  title,
  username: username || "",
});
const msg = (text, extra = {}) => ({ id: 10, date: Date.UTC(2026, 10, 20, 8, 30) / 1000, message: text, ...extra });

describe("KeywordMatcher", () => {
  it("matches any keyword, case-insensitive", () => {
    const m = new KeywordMatcher(["Bitcoin", "ETH"]);
    expect(m.test("bitcoin is up")).toEqual(["Bitcoin"]);
    expect(m.test("nothing")).toBeNull();
  });
  it("supports all-mode", () => {
    const m = new KeywordMatcher(["a1", "b2"], { match: "all" });
    expect(m.test("a1 b2")).toEqual(["a1", "b2"]);
    expect(m.test("a1")).toBeNull();
  });
  it("whole words work with Hebrew and symbols", () => {
    const m = new KeywordMatcher(["art", "#tag", "שלום"], { wholeWord: true });
    expect(m.test("start")).toBeNull();
    expect(m.test("modern art.")).toEqual(["art"]);
    expect(m.test("see #tag!")).toEqual(["#tag"]);
    expect(m.test("אמר שלום לכולם")).toEqual(["שלום"]);
    expect(m.test("שלומית")).toBeNull();
  });
  it("no keywords = everything", () => {
    expect(new KeywordMatcher([]).test("x")).toEqual([]);
  });
  it("highlighter finds every keyword", () => {
    const m = new KeywordMatcher(["btc", "eth"]);
    expect([..."BTC and eth".matchAll(m.highlighter)].map((x) => x[0])).toEqual(["BTC", "eth"]);
  });
  it("leaves out messages with an excluded word, even when a keyword matches", () => {
    const m = new KeywordMatcher(["bitcoin"], { exclude: ["Sponsored", "giveaway"] });
    expect(m.test("Bitcoin rallies")).toEqual(["bitcoin"]);
    expect(m.test("Bitcoin GIVEAWAY - join now")).toBeNull();
    expect(m.test("sponsored: bitcoin wallet")).toBeNull();
    expect(new KeywordMatcher([], { exclude: ["promo"] }).test("big promo")).toBeNull();
    expect(new KeywordMatcher([], { exclude: ["promo"] }).test("real news")).toEqual([]);
  });
  it("exclusions follow the whole-word and case options", () => {
    const m = new KeywordMatcher([], { exclude: ["ad"], wholeWord: true });
    expect(m.test("an ad here")).toBeNull();
    expect(m.test("already read")).toEqual([]);
    expect(new KeywordMatcher([], { exclude: ["AD"], caseSensitive: true }).test("an ad")).toEqual([]);
  });
});

describe("links", () => {
  it("extracts inline, hidden, preview and button links (UTF-16 offsets)", () => {
    const text = "Read 🚀 example.com/a, and click here.";
    const m = msg(text, {
      entities: [
        { className: "MessageEntityUrl", offset: 8, length: 13 },
        { className: "MessageEntityTextUrl", offset: 30, length: 4, url: "https://hidden.example/x" },
      ],
      media: { className: "MessageMediaWebPage", webpage: { className: "WebPage", url: "https://preview.example/p" } },
      replyMarkup: { rows: [{ buttons: [{ className: "KeyboardButtonUrl", url: "https://button.example" },
        { className: "KeyboardButton", type: { className: "InlineButtonTypeUrl", url: "https://new-layer.example" } }] }] },
    });
    expect(extractLinks(m)).toEqual(["https://example.com/a", "https://hidden.example/x", "https://preview.example/p",
      "https://button.example", "https://new-layer.example"]);
  });
  it("finds plain URLs and trims punctuation", () => {
    expect(extractLinks(msg("see https://x.io/p?q=1. and t.me/chan"))).toEqual(["https://x.io/p?q=1", "https://t.me/chan"]);
  });
  it("builds message links", () => {
    expect(messageLink(channel().entity, 55)).toBe("https://t.me/newschan/55");
    expect(messageLink(channel(null).entity, 55)).toBe("https://t.me/c/1234567890/55");
  });
  it("parses channel references", () => {
    expect(parseChannelRef("@foo_bar")).toEqual({ type: "username", value: "foo_bar" });
    expect(parseChannelRef("https://t.me/foo_bar/12")).toEqual({ type: "username", value: "foo_bar" });
    expect(parseChannelRef("t.me/s/foo_bar")).toEqual({ type: "username", value: "foo_bar" });
    expect(parseChannelRef("https://t.me/c/1234/99")).toEqual({ type: "id", value: "-1001234" });
    expect(parseChannelRef("-1001234")).toEqual({ type: "id", value: "-1001234" });
    expect(parseChannelRef("not a channel!")).toEqual({ type: "invalid" });
  });
});

describe("buildRecord", () => {
  it("filters and fills all fields", () => {
    const r = buildRecord(msg("Big LAUNCH today", { fwdFrom: { fromName: "Wire" } }), channel(), new KeywordMatcher(["launch"]), "History");
    expect(r).toMatchObject({
      matchedKeywords: ["launch"], messageLink: "https://t.me/newschan/10", source: "https://t.me/newschan",
      channelId: "-1001234567890", forwardedFrom: "Wire", sender: "News Channel", channelUsername: "@newschan",
    });
    expect(r.postedAt.toISOString()).toBe("2026-11-20T08:30:00.000Z");
    expect(buildRecord(msg("unrelated"), channel(), new KeywordMatcher(["launch"]), "History")).toBeNull();
    expect(buildRecord(msg(""), channel(), new KeywordMatcher([]), "History")).toBeNull();
    expect(buildRecord(msg("x", { action: {} }), channel(), new KeywordMatcher([]), "History")).toBeNull();
  });
  it("can skip forwarded messages", () => {
    const fwd = msg("Big launch", { fwdFrom: { fromName: "Wire" } });
    expect(buildRecord(fwd, channel(), new KeywordMatcher([], { skipForwarded: true }), "History")).toBeNull();
    expect(buildRecord(msg("Big launch"), channel(), new KeywordMatcher([], { skipForwarded: true }), "History")).not.toBeNull();
    expect(buildRecord(fwd, channel(), new KeywordMatcher([]), "History")).not.toBeNull();
  });
  it("can match keywords inside links", () => {
    const m = msg("look", { entities: [{ className: "MessageEntityTextUrl", offset: 0, length: 4, url: "https://s/launch-news" }] });
    expect(buildRecord(m, channel(), new KeywordMatcher(["launch"]), "Live").matchedKeywords).toEqual(["launch"]);
    expect(buildRecord(m, channel(), new KeywordMatcher(["launch"], { searchInLinks: false }), "Live")).toBeNull();
  });
});

describe("repeats", () => {
  const r = (key, text, minute, channelId = "c1") => ({ key, text, channelId, postedAt: new Date(2026, 0, 1, 10, minute) });
  it("ignores links, punctuation, case and niqqud when comparing", () => {
    expect(repeatKey("BREAKING: Rocket alert in the north! https://t.me/x/1")).toBe(repeatKey("breaking - rocket alert in the north https://t.me/y/2"));
    expect(repeatKey("שָׁלוֹם לכולם, חדשות הבוקר")).toBe(repeatKey("שלום לכולם חדשות הבוקר!!"));
    expect(repeatKey("short")).toBe(""); // too short to call a repeat
  });
  it("keeps the first post and lists its later copies", () => {
    const a = r("a", "Rocket alert in the north", 5, "c1");
    const b = r("b", "rocket alert in the north!", 1, "c2");
    const c = r("c", "Something else entirely here", 3);
    const d = r("d", "ROCKET ALERT in the north", 9, "c1");
    const { kept, repeats } = collapseRepeats([a, b, c, d]);
    expect(kept).toEqual([b, c]); // input order, earliest copy kept
    expect(repeats.get(b)).toEqual([a, d]);
    expect(repeats.get(c)).toEqual([]);
  });
});

describe("Collector with the demo service", () => {
  it("collects history in range, reports missing channels", async () => {
    const svc = new DemoService({ historyDays: 20, perDay: 4 });
    const c = new Collector(svc);
    const end = new Date();
    const start = new Date(end.getTime() - 10 * 86400000);
    const recs = await c.run({ channels: ["@marketpulse_demo", "-1001003", "@nope_channel"], keywords: ["bitcoin"],
      options: {}, start, end: new Date(end.getTime() - 1000), mode: "both" });
    expect(recs.length).toBeGreaterThan(0);
    expect(recs.every((r) => /bitcoin/i.test(r.text))).toBe(true);
    expect(recs.every((r) => r.postedAt >= start && r.postedAt <= end)).toBe(true);
    expect(c.summary.failed).toEqual(["@nope_channel"]);
    expect(c.summary.doLive).toBe(false); // end in the past -> history only
    expect(new Set(recs.map((r) => r.channelTitle))).toEqual(new Set(["Market Pulse", "Team Updates (private)"]));
  });

  it("picks up live messages (push + polling) and de-duplicates", async () => {
    const svc = new DemoService({ liveEveryMs: 1e9 });
    const c = new Collector(svc);
    const start = new Date(Date.now() - 3600e3);
    const end = new Date(Date.now() + 1500);
    const p = c.run({ channels: ["@techbriefing_demo"], keywords: ["breaking"], options: {}, start, end, mode: "live", pollSeconds: 0.5 });
    // Wait until the collector is actually listening before posting.
    for (let i = 0; i < 100 && !svc.listeners.size; i++) await new Promise((r) => setTimeout(r, 10));
    const TECH = "-1001002";
    svc.post(TECH, "BREAKING: something happened"); // pushed live
    svc.post(TECH, "nothing relevant"); // filtered out by keyword
    svc.post("-1001001", "BREAKING: other channel"); // channel not being collected
    svc.post(TECH, "BREAKING: found by polling", { silent: true }); // no push: polling must find it
    const recs = await p;
    expect(recs.map((r) => r.text).sort()).toEqual(["BREAKING: found by polling", "BREAKING: something happened"]);
    expect(recs.every((r) => r.collectedVia === "Live" && r.channelTitle === "Tech Briefing")).toBe(true);
    expect(new Set(recs.map((r) => r.key)).size).toBe(recs.length);
  });

  it("can be stopped", async () => {
    const svc = new DemoService({ liveEveryMs: 1e9 });
    const c = new Collector(svc);
    const p = c.run({ channels: ["@marketpulse_demo"], keywords: [], options: {}, start: new Date(Date.now() - 86400e3),
      end: new Date(Date.now() + 3600e3), mode: "both", pollSeconds: 30 });
    setTimeout(() => c.stop(), 300);
    await p;
    expect(c.stopped).toBe(true);
  });

  it("passes excluded words to the filter", async () => {
    const c = new Collector(new DemoService({ historyDays: 5, perDay: 6 }));
    const end = new Date(Date.now() - 1000);
    const all = await new Collector(new DemoService({ historyDays: 5, perDay: 6 })).run({ channels: ["@marketpulse_demo"], keywords: [],
      options: {}, start: new Date(end.getTime() - 4 * 86400e3), end, mode: "history" });
    const word = all[0].text.split(/\s+/).find((w) => w.length > 4);
    const recs = await c.run({ channels: ["@marketpulse_demo"], keywords: [], excludes: [word], options: {},
      start: new Date(end.getTime() - 4 * 86400e3), end, mode: "history" });
    expect(recs.length).toBeLessThan(all.length);
    expect(recs.some((x) => x.text.toLowerCase().includes(word.toLowerCase()))).toBe(false);
  });

  it("rejects live mode with a past end date", async () => {
    const c = new Collector(new DemoService());
    await expect(c.run({ channels: ["@marketpulse_demo"], keywords: [], options: {}, start: new Date(0),
      end: new Date(Date.now() - 1000), mode: "live" })).rejects.toThrow(/future/);
  });
});

describe("Excel", () => {
  it("writes Summary, All Messages and per-channel sheets", async () => {
    const a = channel();
    const b = channel(null, 42, "Private: Ops/Team");
    const m = new KeywordMatcher([]);
    const recs = [
      buildRecord(msg("=SUM(1,2) not a formula\x07", { id: 1 }), a, m, "History"),
      buildRecord(msg("second https://x.io", { id: 2, date: Date.UTC(2026, 10, 21) / 1000 }), b, m, "Live"),
    ];
    const wb = await buildWorkbook(ExcelJS, recs, [["Keywords", "x"]], [{ title: a.title, source: "https://t.me/newschan" }]);
    const buf = await wb.xlsx.writeBuffer();
    const back = new ExcelJS.Workbook();
    await back.xlsx.load(buf);
    expect(back.worksheets.map((w) => w.name)).toEqual(["Summary", "All Messages", "News Channel", "Private_ Ops_Team"]);
    const ws = back.getWorksheet("All Messages");
    expect(ws.getCell("A1").value).toBe("Channel");
    expect(ws.getCell("F2").value).toBe("=SUM(1,2) not a formula");
    expect(ws.getCell("F2").type).toBe(ExcelJS.ValueType.String);
    expect(ws.getCell("I2").value).toEqual({ text: "https://t.me/newschan/1", hyperlink: "https://t.me/newschan/1" });
    expect(ws.getCell("I3").value).toEqual({ text: "https://t.me/c/42/2", hyperlink: "https://t.me/c/42/2" });
    expect(ws.getCell("G3").value).toEqual({ text: "https://x.io", hyperlink: "https://x.io" });
    expect(ws.getCell("L3").value).toBe("Live");
    expect(ws.getCell("C2").value).toBeInstanceOf(Date);
    expect(back.getWorksheet("News Channel").rowCount).toBe(2);
  });
  it("sheet names are valid and unique", () => {
    const used = new Set(["summary"]);
    expect(safeSheetName("Summary", used)).toBe("Summary (2)");
    expect(safeSheetName("x".repeat(40), used)).toBe("x".repeat(31));
    expect(safeSheetName("x".repeat(40), used)).toBe("x".repeat(27) + " (2)");
  });
  it("stores local wall-clock time", () => {
    const d = new Date(2026, 0, 5, 14, 30);
    expect(excelLocalDate(d).toISOString().slice(0, 16)).toBe("2026-01-05T14:30");
  });
});

describe("storage", () => {
  it("encrypts and decrypts, wrong passphrase fails", async () => {
    const blob = await encryptJSON({ session: "secret-session" }, "correct horse");
    expect(blob).not.toContain("secret-session");
    expect(await decryptJSON(blob, "correct horse")).toEqual({ session: "secret-session" });
    await expect(decryptJSON(blob, "wrong")).rejects.toThrow("Wrong passphrase");
  });
  it("reads the Python credentials.ini format and JSON", () => {
    const ini = credentialsFileText({ apiId: "12345", apiHash: "0123456789abcdef0123456789abcdef", phone: "+972 50-123-4567" });
    expect(parseCredentialsFile(ini)).toEqual({ apiId: "12345", apiHash: "0123456789abcdef0123456789abcdef", phone: "+972501234567" });
    expect(parseCredentialsFile('{"api_id": 1, "api_hash": "h", "phone": "+1"}')).toEqual({ apiId: "1", apiHash: "h", phone: "+1" });
  });
  it("upgrades settings saved by older versions", () => {
    const s = mergeSettings({ channels: ["@a"], daily: { enabled: true, time: "07:30", send: false }, ai: { lang: "en" } });
    expect(s.daily.times).toEqual(["07:30"]);
    expect(s.daily).not.toHaveProperty("time");
    expect(s.daily).toMatchObject({ enabled: true, send: false, days: [0, 1, 2, 3, 4, 5, 6], style: "topics", target: "" });
    expect(s.ai).toMatchObject({ lang: "en", style: "topics", speed: "balanced" });
    expect(s.view).toEqual({ sort: "new", hideRepeats: false, time: "", exportScope: "all", showMessages: false });
    expect(s.report).toEqual({ period: "since", from: "", to: "" }); // reports start "since the last report"
    expect(s.excludes).toEqual([]);
    expect(s.options.skipForwarded).toBe(false);
    expect(s.channels).toEqual(["@a"]);
  });
  it("repairs broken schedule values", () => {
    const s = mergeSettings({ daily: { times: ["bad", "18:15"], days: [9, "x"] } });
    expect(s.daily.times).toEqual(["18:15"]);
    expect(s.daily.days).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(mergeSettings(null).daily.times).toEqual(["08:00"]);
  });
  it("validates credentials", () => {
    expect(validateCredentials({ apiId: "12345", apiHash: "0123456789abcdef0123456789abcdef", phone: "+972501234567" })).toEqual([]);
    expect(validateCredentials({ apiId: "x", apiHash: "short", phone: "12" })).toHaveLength(3);
  });
});
