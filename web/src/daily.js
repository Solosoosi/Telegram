// Daily report scheduling (pure functions, local time).
//
// A report is "due" once a scheduled moment has passed and no report was made since then.
// The schedule is one or more times of day on chosen weekdays (Sunday = 0, as Date.getDay()).
// A report covers everything since the previous one (at most MAX_DAYS back; 24 hours for the first).

const HOUR = 3600e3;
export const MAX_DAYS = 3;
export const MAX_TIMES = 4;
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export function parseTime(time) {
  const m = String(time || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) return { h: 8, m: 0 };
  return { h: +m[1], m: +m[2] };
}

const pad = (n) => String(n).padStart(2, "0");
export const normTime = (time) => {
  const { h, m } = parseTime(time);
  return `${pad(h)}:${pad(m)}`;
};

/**
 * The schedule of a daily-report setting: sorted unique times and the weekdays.
 * Accepts a time string ("08:00") or {times, days} (or the older {time}).
 */
export function scheduleOf(daily) {
  const d = typeof daily === "string" ? { times: [daily] } : daily || {};
  const raw = Array.isArray(d.times) && d.times.length ? d.times : [d.time || "08:00"];
  const times = [...new Set(raw.map(normTime))].sort();
  const days = Array.isArray(d.days) && d.days.length ? ALL_DAYS.filter((x) => d.days.includes(x)) : ALL_DAYS;
  return { times, days: days.length ? days : ALL_DAYS };
}

/** The scheduled moment on the same calendar day as `day`. */
export function slotOn(time, day) {
  const { h, m } = parseTime(time);
  const d = new Date(day);
  d.setHours(h, m, 0, 0);
  return d;
}

function slotsOn(schedule, day) {
  if (!schedule.days.includes(day.getDay())) return [];
  return schedule.times.map((time) => slotOn(time, day));
}

const shift = (date, days) => {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
};

/** The most recent scheduled moment at or before `now` (null if there is none in the past week). */
export function lastSlot(daily, now = new Date()) {
  const sch = scheduleOf(daily);
  for (let back = 0; back <= 7; back++) {
    const past = slotsOn(sch, shift(now, -back)).filter((s) => s <= now);
    if (past.length) return past[past.length - 1];
  }
  return null;
}

/** The next scheduled moment after `now`. */
export function nextSlot(daily, now = new Date()) {
  const sch = scheduleOf(daily);
  for (let fwd = 0; fwd <= 7; fwd++) {
    const next = slotsOn(sch, shift(now, fwd)).find((s) => s > now);
    if (next) return next;
  }
  return null;
}

const ms = (d) => (d ? new Date(d).getTime() || 0 : 0);

/**
 * @param daily    settings {enabled, times, days, enabledAt}
 * @param lastRun  ISO string / Date of the last report, or null
 */
export function isDue(daily, lastRun, now = new Date()) {
  if (!daily?.enabled) return false;
  const slot = lastSlot(daily, now);
  return !!slot && Math.max(ms(lastRun), ms(daily.enabledAt)) < slot.getTime();
}

/** When the next report will be made (now if it is due). */
export function nextReportAt(daily, lastRun, now = new Date()) {
  if (!daily?.enabled) return null;
  return isDue(daily, lastRun, now) ? new Date(now) : nextSlot(daily, now);
}

/** Period a report covers. */
export function reportWindow(lastRun, now = new Date()) {
  const earliest = now.getTime() - MAX_DAYS * 24 * HOUR;
  const start = lastRun ? Math.max(ms(lastRun), earliest) : now.getTime() - 24 * HOUR;
  return { start: new Date(start), end: new Date(now) };
}
