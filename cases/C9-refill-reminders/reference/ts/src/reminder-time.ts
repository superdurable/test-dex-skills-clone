/** Parses a pharmacy-entered local time such as "2026-12-01 09:00 Europe/Berlin" with Intl only. */

const LOCAL_REMINDER_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) ([A-Za-z][A-Za-z0-9_+\-/]*)$/;
const DAY_MS = 24 * 60 * 60_000;

export class UnreadableReminderTimeError extends Error {
  public constructor(text: string, reason: string) {
    super(`unreadable reminder time "${text}": ${reason}`);
    this.name = "UnreadableReminderTimeError";
  }
}

/**
 * Returns the instant, in epoch milliseconds, of the local wall time in the given zone.
 * A time skipped by a daylight-saving change is unreadable; a repeated time takes the earlier instant.
 */
export function parseLocalReminderTime(text: string): number {
  const match = LOCAL_REMINDER_TIME.exec(text.trim());
  if (match === null) {
    throw new UnreadableReminderTimeError(text, "expected YYYY-MM-DD HH:MM Area/City");
  }
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number) as [number, number, number, number, number];
  const timeZone = match[6] as string;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    throw new UnreadableReminderTimeError(text, `unknown time zone ${timeZone}`);
  }
  const resolvedTimeZone = formatter.resolvedOptions().timeZone;
  // Intl ignores case; IANA names are case-sensitive elsewhere, so reject a miscased name.
  if (resolvedTimeZone !== timeZone && resolvedTimeZone.toLowerCase() === timeZone.toLowerCase()) {
    throw new UnreadableReminderTimeError(text, `unknown time zone ${timeZone}`);
  }
  const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const calendarCheck = new Date(wallClockAsUtc);
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day ||
    calendarCheck.getUTCHours() !== hour ||
    calendarCheck.getUTCMinutes() !== minute
  ) {
    throw new UnreadableReminderTimeError(text, "no such calendar date or time");
  }
  const offsetsNearby = new Set([
    zoneOffsetMs(formatter, wallClockAsUtc - DAY_MS),
    zoneOffsetMs(formatter, wallClockAsUtc + DAY_MS),
  ]);
  const matchingInstants = [...offsetsNearby]
    .map((offsetMs) => wallClockAsUtc - offsetMs)
    .filter((instant) => localWallClockAsUtc(formatter, instant) === wallClockAsUtc)
    .sort((left, right) => left - right);
  const earliest = matchingInstants[0];
  if (earliest === undefined) {
    throw new UnreadableReminderTimeError(text, "no such local time in that zone");
  }
  return earliest;
}

function zoneOffsetMs(formatter: Intl.DateTimeFormat, instant: number): number {
  return localWallClockAsUtc(formatter, instant) - instant;
}

function localWallClockAsUtc(formatter: Intl.DateTimeFormat, instant: number): number {
  const fields = new Map(formatter.formatToParts(instant).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(
    fields.get("year") ?? 0,
    (fields.get("month") ?? 1) - 1,
    fields.get("day") ?? 1,
    fields.get("hour") ?? 0,
    fields.get("minute") ?? 0,
  );
}
