// Pure, deterministic parsing of "YYYY-MM-DD HH:mm Area/City" into a UTC instant.
export type ParsedFirstReminder =
  | { readonly readable: true; readonly instantMs: number }
  | { readonly readable: false; readonly reason: string };

const PATTERN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})\s+(\S+)$/;

function offsetMs(timestampMs: number, zone: string): number {
  const seconds = Math.floor(timestampMs / 1000) * 1000;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(seconds));
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - seconds;
}

export function parseFirstReminder(text: unknown): ParsedFirstReminder {
  if (typeof text !== "string") return { readable: false, reason: "not text" };
  const match = PATTERN.exec(text.trim());
  if (match === null) return { readable: false, reason: "expected 'YYYY-MM-DD HH:mm Zone'" };
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number) as [number, number, number, number, number];
  const zone = match[6]!;
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day ||
      hour > 23 || minute > 59) {
    return { readable: false, reason: "no such date or time" };
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    return { readable: false, reason: "unknown time zone" };
  }
  const wallMs = wall.getTime();
  const candidates = new Set([offsetMs(wallMs - 86_400_000, zone), offsetMs(wallMs + 86_400_000, zone)]);
  const valid = [...candidates].map((o) => wallMs - o).filter((t) => wallMs - t === offsetMs(t, zone));
  if (valid.length > 0) return { readable: true, instantMs: Math.min(...valid) }; // overlap: earlier occurrence
  // Gap (clock skipped this local time): use the offset before the gap, landing just after it.
  return { readable: true, instantMs: wallMs - Math.min(...candidates) };
}
