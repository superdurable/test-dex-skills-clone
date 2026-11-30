// Converts the pharmacy-entered text "YYYY-MM-DD HH:mm[:ss] Area/City" to a UTC instant.
// Returns undefined when the text cannot be read as a real date, time and time zone.
// Local times skipped by a DST change move forward by the gap; repeated local times use the first occurrence.

const PATTERN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s+(\S+)$/;

function offsetMs(formatter: Intl.DateTimeFormat, utcMs: number): number {
  const seconds = Math.floor(utcMs / 1000) * 1000;
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(seconds))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - seconds;
}

export function parseLocalDateTime(text: string): number | undefined {
  const match = PATTERN.exec(text.trim());
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map((v) => (v === undefined ? 0 : Number(v)));
  const zone = match[7];
  if (year < 2000 || year > 2200) return undefined;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(wall);
  if (
    check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day ||
    check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second
  ) {
    return undefined; // e.g. February 30th, hour 24, minute 61
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
  } catch {
    return undefined; // unknown time zone
  }
  const DAY = 86_400_000;
  const before = offsetMs(formatter, wall - DAY);
  const after = offsetMs(formatter, wall + DAY);
  const candidates = [...new Set([before, after])]
    .map((offset) => wall - offset)
    .filter((utc) => utc + offsetMs(formatter, utc) === wall);
  if (candidates.length > 0) return Math.min(...candidates);
  return wall - before; // inside a DST gap
}
