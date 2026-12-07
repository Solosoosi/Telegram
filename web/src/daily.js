// Daily report scheduling (pure functions, local time).
//
// A report is "due" once the chosen time of day has passed and no report was made since then.
// It covers everything since the previous report (at most MAX_DAYS back; 24 hours for the first).

const HOUR = 3600e3;
export const MAX_DAYS = 3;

export function parseTime(time) {
  const m = String(time || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) return { h: 8, m: 0 };
  return { h: +m[1], m: +m[2] };
}

/** The scheduled moment on the same calendar day as `day`. */
export function slotOn(time, day) {
  const { h, m } = parseTime(time);
  const d = new Date(day);
  d.setHours(h, m, 0, 0);
  return d;
}

/** The most recent scheduled moment at or before `now`. */
export function lastSlot(time, now = new Date()) {
  const today = slotOn(time, now);
  if (today <= now) return today;
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  return slotOn(time, y);
}

/** The next scheduled moment after `now`. */
export function nextSlot(time, now = new Date()) {
  const today = slotOn(time, now);
  if (today > now) return today;
  const tmr = new Date(now);
  tmr.setDate(tmr.getDate() + 1);
  return slotOn(time, tmr);
}

const ms = (d) => (d ? new Date(d).getTime() || 0 : 0);

/**
 * @param daily    settings {enabled, time, enabledAt}
 * @param lastRun  ISO string / Date of the last report, or null
 */
export function isDue(daily, lastRun, now = new Date()) {
  if (!daily?.enabled) return false;
  const slot = lastSlot(daily.time, now).getTime();
  return Math.max(ms(lastRun), ms(daily.enabledAt)) < slot;
}

/** When the next report will be made (now if it is due). */
export function nextReportAt(daily, lastRun, now = new Date()) {
  if (!daily?.enabled) return null;
  return isDue(daily, lastRun, now) ? new Date(now) : nextSlot(daily.time, now);
}

/** Period a report covers. */
export function reportWindow(lastRun, now = new Date()) {
  const earliest = now.getTime() - MAX_DAYS * 24 * HOUR;
  const start = lastRun ? Math.max(ms(lastRun), earliest) : now.getTime() - 24 * HOUR;
  return { start: new Date(start), end: new Date(now) };
}
