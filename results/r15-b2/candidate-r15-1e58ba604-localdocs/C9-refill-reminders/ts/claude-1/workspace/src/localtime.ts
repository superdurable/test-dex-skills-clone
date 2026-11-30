/**
 * Parses "YYYY-MM-DD HH:mm[:ss] <IANA zone>" into a UTC instant (epoch ms).
 * Returns undefined when the text cannot be read (bad shape, impossible date/time, unknown zone).
 * DST gap (nonexistent local time): resolved forward by the gap length. DST overlap: the earlier instant.
 */
const PATTERN = /^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s+([A-Za-z0-9_+\-/]+)\s*$/;

function offsetMs(zone: string, epochMs: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  });
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

export function parseLocalDateTime(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const m = PATTERN.exec(text);
  if (!m) return undefined;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const s = m[6] === undefined ? 0 : Number(m[6]);
  const zone = m[7];
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return undefined;
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(wall);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return undefined; // e.g. Feb 30
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    return undefined;
  }
  try {
    // Candidate instants using the offsets in effect a day before and after.
    const candidates = new Set<number>();
    for (const probe of [wall - 86_400_000, wall + 86_400_000]) {
      const off = offsetMs(zone, probe);
      const t = wall - off;
      if (offsetMs(zone, t) === off) candidates.add(t);
    }
    if (candidates.size > 0) return Math.min(...candidates); // overlap -> earlier
    // Gap: use the offset before the transition, which moves the time forward.
    return wall - offsetMs(zone, wall - 86_400_000);
  } catch {
    return undefined;
  }
}
