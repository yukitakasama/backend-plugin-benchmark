export const DAY_MS = 86_400_000;

export type GroupBy = 'day' | 'week' | 'month';

export interface Interval {
  fromMs: number;
  toMs: number;
}

export interface DaySplit {
  fullDayStart: string | null;
  fullDayEnd: string | null;
  edgeRanges: Interval[];
}

export interface MonthSplit {
  fullMonthStart: string | null;
  fullMonthEnd: string | null;
  edgeRanges: Interval[];
}

function utcMs(
  year: number,
  monthIndex: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): number {
  const d = new Date(0);
  d.setUTCFullYear(year, monthIndex, day);
  d.setUTCHours(hour, minute, second, millisecond);
  return d.getTime();
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Parses a strict ISO-8601 instant with Z or a numeric offset and returns
 * milliseconds since the epoch. Returns null for anything else.
 */
export function parseIsoInstant(value: string): number | null {
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  const zone = match[8];
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMinutes = 0;
  if (zone !== 'Z' && zone !== 'z') {
    const sign = zone[0] === '-' ? -1 : 1;
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }

  // Keep sub-millisecond precision so [from, to) bounds remain exact even
  // though stored timestamps are millisecond-precision ISO strings.
  const fractionMs = fraction ? Number(fraction.padEnd(9, '0')) / 1_000_000 : 0;
  return utcMs(year, month - 1, day, hour, minute, second) + fractionMs - offsetMinutes * 60_000;
}

export function formatDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function formatMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

export function dayFloorMs(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

export function monthFloorMs(ms: number): number {
  const d = new Date(ms);
  return utcMs(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function addMonthsMs(monthStartMs: number, delta: number): number {
  const d = new Date(monthStartMs);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + delta;
  const year = Math.floor(total / 12);
  const monthIndex = ((total % 12) + 12) % 12;
  return utcMs(year, monthIndex, 1);
}

export function bucketFloorMs(ms: number, groupBy: GroupBy): number {
  if (groupBy === 'day') return dayFloorMs(ms);
  if (groupBy === 'month') return monthFloorMs(ms);
  const dayStart = dayFloorMs(ms);
  const offsetDays = (new Date(dayStart).getUTCDay() + 6) % 7;
  return dayStart - offsetDays * DAY_MS;
}

export function nextBucketMs(bucketStartMs: number, groupBy: GroupBy): number {
  if (groupBy === 'day') return bucketStartMs + DAY_MS;
  if (groupBy === 'week') return bucketStartMs + 7 * DAY_MS;
  return addMonthsMs(bucketStartMs, 1);
}

/** All aligned buckets that intersect [fromMs, toMs), in ascending order. */
export function listBuckets(fromMs: number, toMs: number, groupBy: GroupBy): string[] {
  const first = bucketFloorMs(fromMs, groupBy);
  // For an exclusive upper bound, the last intersecting bucket is the one
  // containing the instant just before `toMs`. An exact integer millisecond
  // upper bound excludes that millisecond, while a sub-millisecond upper
  // bound still intersects the millisecond bucket it falls in.
  const last = bucketFloorMs(
    Number.isInteger(toMs) ? toMs - 1 : Math.floor(toMs),
    groupBy,
  );
  const buckets: string[] = [];
  for (let cursor = first; cursor <= last; cursor = nextBucketMs(cursor, groupBy)) {
    buckets.push(formatDay(cursor));
    if (buckets.length > 10_000) throw new Error('bucket generation did not converge');
  }
  return buckets;
}

/** Maps a UTC day (YYYY-MM-DD) to the formatted start of its bucket. */
export function bucketStartForDay(day: string, groupBy: GroupBy): string {
  if (groupBy === 'month') return `${day.slice(0, 7)}-01`;
  if (groupBy === 'day') return day;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return formatDay(bucketFloorMs(ms, 'week'));
}

/**
 * Splits [fromMs, toMs) into complete UTC days (queryable from the daily
 * rollup) and up to two partial edges (queryable from the order facts).
 */
export function splitByUtcDay(fromMs: number, toMs: number): DaySplit {
  const edgeRanges: Interval[] = [];
  let cursor = fromMs;
  const fromDayStart = dayFloorMs(fromMs);
  if (cursor > fromDayStart) {
    const edgeEnd = Math.min(toMs, fromDayStart + DAY_MS);
    if (edgeEnd > cursor) edgeRanges.push({ fromMs: cursor, toMs: edgeEnd });
    cursor = edgeEnd;
  }
  const fullEnd = dayFloorMs(toMs);
  let fullDayStart: string | null = null;
  let fullDayEnd: string | null = null;
  if (cursor < fullEnd) {
    fullDayStart = formatDay(cursor);
    fullDayEnd = formatDay(fullEnd);
    cursor = fullEnd;
  }
  if (cursor < toMs) edgeRanges.push({ fromMs: cursor, toMs });
  return { fullDayStart, fullDayEnd, edgeRanges };
}

/**
 * Splits [fromMs, toMs) into complete UTC calendar months (queryable from
 * the monthly user rollup) and the partial regions around them.
 */
export function splitByUtcMonth(fromMs: number, toMs: number): MonthSplit {
  const firstFullMonth =
    fromMs === monthFloorMs(fromMs) ? monthFloorMs(fromMs) : addMonthsMs(monthFloorMs(fromMs), 1);
  const lastFullMonthEnd = monthFloorMs(toMs);
  const edgeRanges: Interval[] = [];
  if (firstFullMonth < lastFullMonthEnd) {
    if (fromMs < firstFullMonth) edgeRanges.push({ fromMs, toMs: firstFullMonth });
    if (lastFullMonthEnd < toMs) edgeRanges.push({ fromMs: lastFullMonthEnd, toMs });
    return {
      fullMonthStart: formatMonth(firstFullMonth),
      fullMonthEnd: formatMonth(lastFullMonthEnd),
      edgeRanges,
    };
  }
  edgeRanges.push({ fromMs, toMs });
  return { fullMonthStart: null, fullMonthEnd: null, edgeRanges };
}
