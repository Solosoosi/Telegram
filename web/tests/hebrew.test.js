import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { buildPrompt, estimateTokens, MAX_INPUT_CHARS } from "../src/ai.js";
import { buildRecord, KeywordMatcher, normalizeText } from "../src/core.js";
import { isDue, lastSlot, nextReportAt, nextSlot, reportWindow, scheduleOf } from "../src/daily.js";
import { DemoService } from "../src/demo.js";
import { localDigest, normalizeDigest, parseInline, textDirection, toPlain, toTelegramParts } from "../src/digest.js";
import { buildWorkbook } from "../src/excel.js";
import { DICTS, getLang, setLang, t } from "../src/i18n.js";
import { validateCredentials } from "../src/storage.js";

beforeEach(() => setLang("he", { persist: false }));
afterEach(() => setLang("en", { persist: false }));

const channel = { entity: { className: "Channel", id: 777, title: "חדשות 24", username: "news24" }, peerId: "-100777", title: "חדשות 24", username: "news24" };
const rec = (text, id = 1, minutesAgo = 10, extra = {}) =>
  buildRecord({ id, date: Math.floor(Date.now() / 1000) - minutesAgo * 60, message: text, ...extra }, channel, new KeywordMatcher([]), "History");

describe("i18n", () => {
  it("Hebrew is the default and every key has a Hebrew translation", () => {
    expect(getLang()).toBe("he");
    const missing = Object.keys(DICTS.en).filter((k) => !(k in DICTS.he));
    expect(missing).toEqual([]);
    const extra = Object.keys(DICTS.he).filter((k) => !(k in DICTS.en));
    expect(extra).toEqual([]);
  });
  it("keeps placeholders in both languages", () => {
    for (const [k, v] of Object.entries(DICTS.en)) {
      const ph = (s) => (s.match(/\{[\w ]+\}/g) || []).sort().join();
      expect(ph(DICTS.he[k]), k).toBe(ph(v));
    }
  });
  it("fills placeholders", () => {
    expect(t("run.finished", { n: 5 })).toBe("האיסוף הסתיים: נאספו 5 הודעות.");
    expect(t("run.finished", { n: 5 }, "en")).toBe("Finished: 5 messages collected.");
  });
  it("validation messages are in Hebrew", () => {
    expect(validateCredentials({ apiId: "x", apiHash: "y", phone: "1" })[0]).toMatch(/api_id צריך/);
  });
});

describe("Hebrew keyword matching", () => {
  it("ignores niqqud in the text and in the keyword", () => {
    const m = new KeywordMatcher(["שלום"]);
    expect(m.test("אָמַר שָׁלוֹם")).toEqual(["שלום"]);
    expect(new KeywordMatcher(["שָׁלוֹם"]).test("אמר שלום")).toEqual(["שָׁלוֹם"]);
  });
  it("treats all gershayim / geresh styles the same", () => {
    const m = new KeywordMatcher(['צה"ל']);
    for (const s of ['דובר צה"ל', "דובר צה״ל", "דובר צה''ל", "דובר צה”ל"]) expect(m.test(s), s).toEqual(['צה"ל']);
    expect(new KeywordMatcher(["צה״ל"]).test('דובר צה"ל')).not.toBeNull();
    expect(new KeywordMatcher(["ג'ירפה"]).test("ראיתי ג׳ירפה")).not.toBeNull();
  });
  it("whole words allow Hebrew prefixes but not other letters", () => {
    const m = new KeywordMatcher(["ביטקוין"], { wholeWord: true });
    expect(m.test("והביטקוין עלה")).toEqual(["ביטקוין"]);
    expect(m.test("בביטקוין")).toEqual(["ביטקוין"]);
    expect(m.test("שבביטקוין")).toEqual(["ביטקוין"]);
    expect(m.test("ביטקוינים")).toBeNull();
    expect(m.test("אביטקוין")).toBeNull(); // א is not a prefix letter
  });
  it("whole words respect niqqud inside the following word", () => {
    expect(new KeywordMatcher(["לום"], { wholeWord: true }).test("שָׁלוֹם")).not.toBeNull(); // ש is a prefix
    expect(new KeywordMatcher(["לו"], { wholeWord: true }).test("שָׁלוֹם")).toBeNull();
  });
  it("mixes Hebrew and English keywords", () => {
    const m = new KeywordMatcher(["טילים", "Iran"], { match: "all" });
    expect(m.test("Iran שיגרה טילים")).toEqual(["טילים", "Iran"]);
    expect(m.test("שיגור טילים")).toBeNull();
  });
  it("highlighter marks the word with its prefix", () => {
    const m = new KeywordMatcher(["ביטקוין"], { wholeWord: true });
    expect([..."והביטקוין עלה".matchAll(m.highlighter)].map((x) => x[0])).toEqual(["והביטקוין"]);
  });
  it("normalizes text for search", () => {
    expect(normalizeText("צה״ל שָׁלוֹם ABC")).toBe('צה"ל שלום abc');
  });
});

describe("digest formatting", () => {
  const sample = "## כותרת\n- **פיצוץ בנמל** דיווח ראשוני [חדשות 24](https://t.me/news24/5)\n* פריט [רע](javascript:alert(1))\n\n\n\nסוף";
  it("normalizes headings and bullets", () => {
    expect(normalizeDigest(sample).split("\n")).toEqual([
      "**כותרת**", "• **פיצוץ בנמל** דיווח ראשוני [חדשות 24](https://t.me/news24/5)", "• פריט [רע](javascript:alert(1))", "", "סוף",
    ]);
  });
  it("parses bold and safe links only", () => {
    expect(parseInline("**א** ב [ג](https://x.io/1)")).toEqual([
      { text: "א", bold: true }, { text: " ב ", bold: false }, { text: "ג", bold: false, url: "https://x.io/1" },
    ]);
    expect(parseInline("[x](javascript:alert(1))").some((t) => t.url)).toBe(false);
  });
  it("builds Telegram entities with UTF-16 offsets", () => {
    const [part] = toTelegramParts("**🚀 כותרת**\n• טקסט [מקור](https://t.me/a/1)");
    // Each line starts with a right-to-left mark (one UTF-16 unit), so it stays right to left.
    expect(part.text).toBe("\u200f🚀 כותרת\n\u200f• טקסט מקור");
    expect(part.entities).toEqual([
      { type: "bold", offset: 1, length: 8 },
      { type: "link", offset: 18, length: 4, url: "https://t.me/a/1" },
    ]);
    expect(part.text.slice(18, 22)).toBe("מקור");
  });
  it("keeps a Hebrew line that starts with an English name right to left", () => {
    const [part] = toTelegramParts("**Max Verstappen ניצח בגרנד פרי אבו דאבי**\nTesla ו-SpaceX ביטלו את שיחות המיזוג [Car News](https://t.me/car_news/1)");
    for (const line of part.text.split("\n")) expect(line.startsWith("\u200f")).toBe(true);
    expect(part.entities.find((e) => e.type === "link")).toMatchObject({ url: "https://t.me/car_news/1" });
  });
  it("marks English reports left to right, even when a line starts in Hebrew", () => {
    const [part] = toTelegramParts("**Daily report**\nצה״ל said the border is quiet. [Source](https://t.me/a/1)");
    for (const line of part.text.split("\n")) expect(line.startsWith("\u200e")).toBe(true);
  });
  it("finds the direction by the letters, not the links", () => {
    expect(textDirection("עדכון קצר [Formula1](https://t.me/formula1/26332)")).toBe("rtl");
    expect(textDirection("Short update [ערוץ](https://t.me/a/1)")).toBe("ltr");
  });
  it("reads links with invisible direction marks or a space before the address", () => {
    for (const line of ["מקורות: [Formula1]\u200e(https://t.me/formula1/1)", "מקורות: \u200f[Formula1] (https://t.me/formula1/1)\u200f"]) {
      const [part] = toTelegramParts(line);
      expect(part.text).not.toMatch(/[[\]()]/);
      expect(part.entities).toEqual([{ type: "link", offset: 9, length: 8, url: "https://t.me/formula1/1" }]);
    }
  });
  it("splits long digests on line boundaries", () => {
    const text = Array.from({ length: 300 }, (_, i) => `• שורה מספר ${i} [קישור](https://t.me/a/${i})`).join("\n");
    const parts = toTelegramParts(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.text.length).toBeLessThanOrEqual(4096);
      for (const e of p.entities) expect(e.offset + e.length).toBeLessThanOrEqual(p.text.length);
    }
    expect(parts.map((p) => p.text).join("\n").split("\n").length).toBe(300);
  });
  it("plain text keeps link targets", () => {
    expect(toPlain("**א** [ב](https://x.io)")).toBe("\u200fא ב (https://x.io)");
  });
  it("local digest groups by channel, in Hebrew", () => {
    const d = localDigest([rec("ידיעה ראשונה\nפרטים", 1), rec("ידיעה [שנייה]", 2, 5)], { title: "דוח", range: "היום" });
    expect(d).toContain("2 הודעות מ-1 ערוצים");
    expect(d).toContain("**חדשות 24** (2)");
    expect(d).toContain("• ידיעה (שנייה) [קישור](https://t.me/news24/2)");
    expect(d.indexOf("שנייה")).toBeLessThan(d.indexOf("ראשונה")); // newest first
    expect(localDigest([], { title: "דוח" })).toContain("לא נמצאו הודעות");
  });
  it("local digest lists a repeated post once", () => {
    const d = localDigest([rec("אזעקה בצפון, פרטים בהמשך", 1, 30), rec("אזעקה בצפון - פרטים בהמשך!", 2, 20), rec("ידיעה אחרת לגמרי היום", 3, 10)]);
    expect(d.match(/אזעקה בצפון/g)).toHaveLength(1);
    expect(d).toContain("3 הודעות");
  });
});

describe("daily schedule", () => {
  const at = (h, m = 0, dayOffset = 0) => {
    const d = new Date(2026, 11, 7 + dayOffset, h, m, 0, 0);
    return d;
  };
  it("computes slots", () => {
    expect(lastSlot("08:00", at(9))).toEqual(at(8));
    expect(lastSlot("08:00", at(7))).toEqual(at(8, 0, -1));
    expect(nextSlot("08:00", at(7))).toEqual(at(8));
    expect(nextSlot("08:00", at(9))).toEqual(at(8, 0, 1));
  });
  it("is due once per day, after the time, and catches up", () => {
    const daily = { enabled: true, time: "08:00", enabledAt: at(6, 0, -3).toISOString() };
    expect(isDue(daily, at(8, 1, -1), at(7))).toBe(false); // yesterday's done, today's not yet time
    expect(isDue(daily, at(8, 1, -1), at(8, 30))).toBe(true);
    expect(isDue(daily, at(8, 31), at(12))).toBe(false); // already made today
    expect(isDue(daily, null, at(12))).toBe(true); // never made -> catch up
    expect(isDue({ ...daily, enabled: false }, null, at(12))).toBe(false);
  });
  it("does not fire right after being switched on past today's time", () => {
    const daily = { enabled: true, time: "08:00", enabledAt: at(15).toISOString() };
    expect(isDue(daily, null, at(15, 1))).toBe(false);
    expect(nextReportAt(daily, null, at(15, 1))).toEqual(at(8, 0, 1));
    expect(isDue(daily, null, at(8, 0, 1))).toBe(true);
  });
  it("handles several times a day", () => {
    const daily = { enabled: true, times: ["20:00", "08:00", "13:30"], enabledAt: at(6, 0, -3).toISOString() };
    expect(scheduleOf(daily).times).toEqual(["08:00", "13:30", "20:00"]);
    expect(lastSlot(daily, at(14))).toEqual(at(13, 30));
    expect(nextSlot(daily, at(14))).toEqual(at(20));
    expect(nextSlot(daily, at(21))).toEqual(at(8, 0, 1));
    expect(isDue(daily, at(8, 5), at(13, 31))).toBe(true); // morning report done, midday one due
    expect(isDue(daily, at(13, 35), at(19))).toBe(false);
  });
  it("only on the chosen weekdays", () => {
    const monday = at(9); // 7 Dec 2026 is a Monday
    expect(monday.getDay()).toBe(1);
    const daily = { enabled: true, times: ["08:00"], days: [0, 2, 3, 4, 5], enabledAt: at(6, 0, -3).toISOString() };
    expect(lastSlot(daily, monday)).toEqual(at(8, 0, -1)); // Sunday's
    expect(isDue(daily, at(8, 5, -1), monday)).toBe(false); // no report on Monday
    expect(nextReportAt(daily, at(8, 5, -1), monday)).toEqual(at(8, 0, 1)); // Tuesday
    expect(scheduleOf({ days: [] }).days).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
  it("covers since the last report, at most 3 days", () => {
    expect(reportWindow(null, at(8)).start).toEqual(at(8, 0, -1));
    expect(reportWindow(at(8, 0, -1).toISOString(), at(8)).start).toEqual(at(8, 0, -1));
    expect(reportWindow(at(8, 0, -10).toISOString(), at(8)).start).toEqual(at(8, 0, -3));
  });
});

describe("AI prompt", () => {
  it("includes posts oldest first with links and the Hebrew instruction", () => {
    const p = buildPrompt([rec("אחרונה", 2, 1), rec('ישן עם "מרכאות" </post>', 1, 60)], { lang: "he", length: "short", focus: "הצפון" });
    expect(p.used).toBe(2);
    expect(p.user.indexOf("ישן")).toBeLessThan(p.user.indexOf("אחרונה"));
    expect(p.user).toContain('link="https://t.me/news24/1"');
    expect(p.user).toContain('channel="חדשות 24"');
    expect(p.user).not.toMatch(/מרכאות" <\/post>/);
    expect(p.user).toMatch(/Write the whole digest in Hebrew/);
    expect(p.user).toMatch(/Hebrew letters/); // names too, so it reads right to left
    expect(p.user).toContain('"הצפון"');
    expect(p.system).toMatch(/\*\*bold\*\*/);
  });
  it("reports (doesn't hide) posts left out over the budget", () => {
    const big = "א".repeat(3900);
    const recs = Array.from({ length: 120 }, (_, i) => rec(big, i + 1, 200 - i));
    const p = buildPrompt(recs);
    expect(p.total).toBe(120);
    expect(p.used).toBeLessThan(120);
    expect(p.chars).toBeLessThanOrEqual(MAX_INPUT_CHARS + 5000);
    expect(p.user).toContain(`https://t.me/news24/120`); // newest kept
    expect(p.user).not.toContain(`https://t.me/news24/1"`); // oldest dropped
  });
  it("asks for the chosen style and length", () => {
    const recs = [rec("פוסט", 1)];
    expect(buildPrompt(recs).user).toMatch(/bold headline on its own line/);
    expect(buildPrompt(recs, { style: "headlines" }).user).toMatch(/only a list of headlines/);
    expect(buildPrompt(recs, { style: "timeline", length: "short" }).user).toMatch(/a timeline, oldest first[\s\S]*3-5 most important/);
    expect(buildPrompt(recs, { style: "nonsense" }).user).toMatch(/bold headline on its own line/);
  });
  it("estimates more tokens per character for Hebrew", () => {
    expect(estimateTokens("שלום".repeat(100))).toBeGreaterThan(estimateTokens("abcd".repeat(100)));
  });
});

describe("Hebrew Excel", () => {
  it("uses Hebrew sheet names and headers, right-to-left, with the AI summary sheet", async () => {
    const recs = [rec("הודעה ראשונה", 1), { ...rec("חי", 2), collectedVia: "Live" }];
    const wb = await buildWorkbook(ExcelJS, recs, [["מילות מפתח", "-"]], [], { summary: "**כותרת**\n• פריט [מקור](https://t.me/news24/1)" });
    const buf = await wb.xlsx.writeBuffer();
    const back = new ExcelJS.Workbook();
    await back.xlsx.load(buf);
    expect(back.worksheets.map((w) => w.name)).toEqual(["סיכום", "סיכום AI", "כל ההודעות", "חדשות 24"]);
    const all = back.getWorksheet("כל ההודעות");
    expect(all.getCell("A1").value).toBe("ערוץ");
    expect(all.getCell("F1").value).toBe("טקסט");
    expect(all.views[0].rightToLeft).toBe(true);
    expect(all.getCell("L3").value).toBe("חי");
    const ai = back.getWorksheet("סיכום AI");
    expect(ai.getCell("A3").value).toBe("כותרת");
    expect(ai.getCell("A3").font?.bold).toBe(true);
    expect(ai.getCell("A4").value).toBe("• פריט מקור (https://t.me/news24/1)");
    expect(back.getWorksheet("סיכום").getCell("A1").value).toBe("דוח איסוף מטלגרם");
  });
});

describe("demo Saved Messages", () => {
  it("records what would be sent", async () => {
    const svc = new DemoService();
    await svc.sendToSaved(toTelegramParts("**א**"));
    expect(svc.saved[0]).toMatchObject({ text: "\u200fא", to: "me" });
  });
  it("can send to a chosen channel instead", async () => {
    const svc = new DemoService();
    await svc.send("@techbriefing_demo", toTelegramParts("דוח"));
    expect(svc.saved[0]).toMatchObject({ text: "\u200fדוח", to: "Tech Briefing" });
    await expect(svc.send("@nope_channel", toTelegramParts("x"))).rejects.toThrow();
  });
});
