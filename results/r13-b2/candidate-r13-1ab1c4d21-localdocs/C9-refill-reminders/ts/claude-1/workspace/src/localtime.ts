// Parses "YYYY-MM-DD HH:mm[:ss] Area/City" into epoch ms. Returns undefined when unreadable.
const PATTERN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?[ ]+([A-Za-z0-9_+\-/]+)$/;

function offsetMs(zone: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(utcMs));
  const v: Record<string, number> = {};
  for (const p of parts) if (p.type !== "literal") v[p.type] = Number(p.value);
  const asUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

export function parseLocalDateTime(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const m = PATTERN.exec(text.trim());
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number);
  const zone = m[7];
  if (h > 23 || mi > 59 || s > 59) return undefined;
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(guess);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return undefined;
  try {
    const before = offsetMs(zone, guess - 86_400_000);
    const after = offsetMs(zone, guess + 86_400_000);
    const valid: number[] = [];
    for (const o of new Set([before, after])) {
      const c = guess - o;
      if (offsetMs(zone, c) === o) valid.push(c);
    }
    // Repeated local time (clock goes back): earlier instant. Skipped local time: shifted forward.
    const result = valid.length > 0 ? Math.min(...valid) : guess - before;
    return Number.isFinite(result) ? result : undefined;
  } catch {
    return undefined; // unknown time zone
  }
}
