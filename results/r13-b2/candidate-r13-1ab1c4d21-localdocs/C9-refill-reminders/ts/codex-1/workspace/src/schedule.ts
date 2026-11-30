import { Temporal } from "@js-temporal/polyfill";

export const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60 * 1_000;

export function parseFirstReminder(value: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+([a-z][a-z0-9._+-]*(?:\/[a-z0-9._+-]+)*)$/i
    .exec(value.trim());
  if (!match) return null;

  const [, day, time, zone] = match;
  try {
    const local = Temporal.PlainDateTime.from(`${day}T${time}`, { overflow: "reject" });
    return local.toZonedDateTime(zone, { disambiguation: "reject" }).epochMilliseconds;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
