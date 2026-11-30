// Parsing of "YYYY-MM-DD HH:mm[:ss] Zone" into an instant (epoch ms).
// DST rules: a wall time that does not exist (spring-forward gap) moves forward by the gap;
// an ambiguous wall time (fall-back overlap) uses the first occurrence.

const PATTERN = /^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s+(\S+)\s*$/;

function offsetMs(zone: string, epochMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(epochMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/** Returns epoch ms, or undefined when the text cannot be read. */
export function parseLocalReminderTime(text: string): number | undefined {
  try {
    const m = PATTERN.exec(text);
    if (!m) return undefined;
    const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
    const s = m[6] === undefined ? 0 : Number(m[6]);
    const zone = m[7];
    if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return undefined;
    const wall = Date.UTC(y, mo - 1, d, h, mi, s);
    if (new Date(wall).getUTCDate() !== d) return undefined; // e.g. Feb 30
    new Intl.DateTimeFormat("en-US", { timeZone: zone }); // throws RangeError on unknown zone
    const before = offsetMs(zone, wall - 36 * 3600_000);
    const after = offsetMs(zone, wall + 36 * 3600_000);
    const valid = [before, after]
      .map((off) => wall - off)
      .filter((t) => offsetMs(zone, t) === wall - t)
      .sort((a, b) => a - b);
    const result = valid.length > 0 ? valid[0] : wall - before; // gap: shift forward
    return Number.isFinite(result) ? result : undefined;
  } catch {
    return undefined;
  }
}
