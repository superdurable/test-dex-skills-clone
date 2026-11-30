/** Runtime configuration, read once from the environment. */
export interface AppConfig {
  readonly dexServerAddress: string;
  readonly visitServiceUrl: string;
  readonly httpPort: number;
  /** A home visit that nobody stops ends on its own after this long (21 days). */
  readonly visitMaxMs: number;
  /** Visit job polling: first delay and cap (backoff doubles in between). */
  readonly visitPollFirstMs: number;
  readonly visitPollMaxMs: number;
  /** Application polling of its visit job: first delay and cap. */
  readonly appPollFirstMs: number;
  readonly appPollMaxMs: number;
}

const DAY_MS = 24 * 60 * 60_000;

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

export function loadConfig(): AppConfig {
  const visitServiceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!visitServiceUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return {
    dexServerAddress: process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:41871",
    visitServiceUrl: visitServiceUrl.replace(/\/+$/, ""),
    httpPort: num("PORT", 8080),
    visitMaxMs: num("VISIT_MAX_MS", 21 * DAY_MS),
    visitPollFirstMs: num("VISIT_POLL_FIRST_MS", 1000),
    visitPollMaxMs: num("VISIT_POLL_MAX_MS", 60_000),
    appPollFirstMs: num("APP_POLL_FIRST_MS", 1000),
    appPollMaxMs: num("APP_POLL_MAX_MS", 30_000),
  };
}

/** Whole-second Timer duration, at least one second. */
export function timerMs(ms: number): number {
  return Math.max(1000, Math.ceil(ms / 1000) * 1000);
}
