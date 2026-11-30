// HTTP clients for the provided property-management and key-card services.

export interface KeyCardSetup {
  readonly setup_id: string;
  readonly lock_id: string;
  readonly encoder_profile: string;
}

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/+$/, "");
}

async function post<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${baseUrl()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  if (!response.ok) {
    throw new Error(`POST ${path} failed: ${response.status} ${json?.error ?? text}`);
  }
  return json as T;
}

/** PMS answers within seconds; the reference makes repeats return the same number. */
export async function requestRegistrationNumber(
  reference: string, hotelCode: string, roomNumber: string, cancel: AbortSignal,
): Promise<string> {
  const result = await post<{ registration_number: string }>(
    "/pms/registration-numbers",
    { reference, hotel_code: hotelCode, room_number: roomNumber },
    AbortSignal.any([cancel, AbortSignal.timeout(30_000)]),
  );
  if (!result.registration_number) throw new Error("PMS returned no registration number");
  return result.registration_number;
}

/** Key-card setup answers within 8 minutes; a 9 minute call timeout leaves room for that. */
export async function setUpKeyCards(
  reference: string, hotelCode: string, roomNumber: string, cancel: AbortSignal,
): Promise<KeyCardSetup> {
  return post<KeyCardSetup>(
    "/key-cards/room-setups",
    { reference, hotel_code: hotelCode, room_number: roomNumber },
    AbortSignal.any([cancel, AbortSignal.timeout(9 * 60_000)]),
  );
}
