// One reading of dates and times: a value with a UTC offset is that instant; anything without one (a date, a date-time,
// "today", a daily cap) is the clock of `timeZone`, or of this computer when none is given.

const DATE_ONLY = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const ZONELESS = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/i;
const ISO_START = /^(\d{4})-(\d{2})-(\d{2})/;

/** The clock reading in `timeZone` at `time`, written as if it were UTC. */
function wallClock(time: number, timeZone: string | undefined): number {
  if (!timeZone) {
    const local = new Date(time);
    const wall = new Date(0);
    wall.setUTCFullYear(local.getFullYear(), local.getMonth(), local.getDate());
    wall.setUTCHours(local.getHours(), local.getMinutes(), local.getSeconds(), local.getMilliseconds());
    return wall.getTime();
  }
  const format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" });
  const parts = Object.fromEntries(format.formatToParts(new Date(time)).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, ((time % 1000) + 1000) % 1000);
}

// The instant at which `timeZone` shows `wall`. A time that happens twice is the earlier one; a time the clocks skip
// moves forward by the length of the gap, so a skipped midnight is the first instant of that day.
function instantOf(wall: number, timeZone: string | undefined): number {
  const [before, after] = [-86_400_000, 86_400_000].map((shift) => wall - (wallClock(wall + shift, timeZone) - (wall + shift)));
  const exact = [before, after].filter((time) => wallClock(time, timeZone) === wall);
  return exact.length ? Math.min(...exact) : before;
}

export const isDateOnly = (value: string): boolean => DATE_ONLY.test(value.trim()) || !/\d:\d/.test(value);

export const isZonelessDateTime = (value: string): boolean => ZONELESS.test(value.trim());

/** A caller's date or date-time as an instant; undefined when it is not a real one. */
export function parseWhen(value: string, timeZone?: string): Date | undefined {
  const text = value.trim();
  const calendar = ISO_START.exec(text);
  // Date rolls 2026-02-30 over into March.
  if (calendar && new Date(Date.UTC(+calendar[1], +calendar[2] - 1, +calendar[3])).getUTCDate() !== +calendar[3]) return undefined;
  const parts = DATE_ONLY.exec(text) ?? ZONELESS.exec(text);
  if (parts) {
    const [, year, month = "01", day = "01", hour = "00", minute = "00", second = "00", fraction = ""] = parts;
    if (+month < 1 || +month > 12 || +day < 1 || +day > 31 || +hour > 24 || +minute > 59 || +second > 59) return undefined;
    if (+hour === 24 && (+minute > 0 || +second > 0)) return undefined;
    return new Date(instantOf(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second, +fraction.padEnd(3, "0").slice(0, 3)), timeZone));
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return undefined;
  // Other spellings ("March 5 2026") are read by Date as this computer's time; carry that clock into `timeZone`.
  return timeZone && !/(Z|GMT|UTC|[+-]\d{2}:?\d{2})\b/i.test(text) ? new Date(instantOf(wallClock(parsed.getTime(), undefined), timeZone)) : parsed;
}

/** The calendar day (YYYY-MM-DD) that `time` falls on. */
export function localDay(time: Date | number, timeZone?: string): string {
  return new Date(wallClock(+time, timeZone)).toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function startOfDay(day: string, timeZone?: string): Date {
  return new Date(instantOf(Date.parse(`${day}T00:00:00Z`), timeZone));
}

/** Mail dated `from` or later and earlier than `until`. */
export interface DateRange {
  from?: Date;
  until?: Date;
}

/** Both bounds are inclusive: a date takes in its whole local day, a date-time ends at that instant. */
export function parseDateRange(dateFrom?: string, dateTo?: string): DateRange {
  const read = (value: string): Date => {
    const date = parseWhen(value);
    if (!date) throw new Error(`Invalid date value: ${value}`);
    return date;
  };
  const range: DateRange = {};
  if (dateFrom) range.from = read(dateFrom);
  if (dateTo) {
    const to = read(dateTo);
    range.until = isDateOnly(dateTo) ? startOfDay(addDays(localDay(to), 1)) : new Date(to.getTime() + 1);
  }
  return range;
}

export function isInRange(time: Date | string | undefined, range: DateRange): boolean {
  const at = new Date(time ?? Number.NaN).getTime();
  return !Number.isNaN(at) && (!range.from || at >= range.from.getTime()) && (!range.until || at < range.until.getTime());
}

export interface DayCount {
  /** The day the count belongs to. */
  date: string;
  count: number;
  /** When the count last grew. Missing in counts stored by older versions, whose `date` is a UTC day. */
  at?: string;
}

/** What a daily counter has used today. An older stored count stays in force if either reading of today matches. */
export function usedToday(counter: DayCount, now: number, timeZone?: string): number {
  const today = localDay(now, timeZone);
  const same = counter.at ? localDay(Date.parse(counter.at), timeZone) === today : counter.date === today || counter.date === localDay(now, "UTC");
  return same ? counter.count : 0;
}

export function addToday(counter: DayCount, add: number, now: number, timeZone?: string): DayCount {
  if (add === 0) return counter;
  return { date: localDay(now, timeZone), count: usedToday(counter, now, timeZone) + add, at: new Date(now).toISOString() };
}
