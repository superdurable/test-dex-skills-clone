// Thin HTTP client for the provided home visit service (see SERVICES.md). No stand-in is implemented here.
export type VisitStatus = "scheduled" | "pass" | "fail" | "cancelled";

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

async function call(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<VisitStatus> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(baseUrl() + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const json = (await response.json().catch(() => ({}))) as { status?: VisitStatus; error?: string };
  if (!response.ok || !json.status) {
    throw new Error(`visit service ${method} ${path} failed: ${response.status} ${json.error ?? ""}`);
  }
  return json.status;
}

export interface BookingDetails {
  readonly visitNumber: string;
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
}

/** Idempotent: the reference makes a repeated booking book once. */
export function bookVisit(details: BookingDetails, reference: string, signal?: AbortSignal) {
  return call("POST", "/visits/home-visits", {
    reference,
    visit_number: details.visitNumber,
    application_number: details.applicationNumber,
    applicant: details.applicant,
    animal: details.animal,
  }, signal);
}

export function getVisitStatus(visitNumber: string, signal?: AbortSignal) {
  return call("GET", `/visits/home-visits/${encodeURIComponent(visitNumber)}`, undefined, signal);
}

/** Idempotent; a visit that is already done keeps its status. */
export function cancelVisit(visitNumber: string, signal?: AbortSignal) {
  return call("POST", `/visits/home-visits/${encodeURIComponent(visitNumber)}/cancellation`, {}, signal);
}
