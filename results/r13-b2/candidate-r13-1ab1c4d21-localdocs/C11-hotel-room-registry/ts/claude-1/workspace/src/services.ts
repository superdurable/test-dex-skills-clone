/** HTTP clients for the provided property-management and key-card services. */
export interface Registration { readonly registration_number: string }
export interface KeyCardSetup { readonly setup_id: string; readonly lock_id: string; readonly encoder_profile: string }

async function post<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`POST ${url} -> ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}

export class Services {
  public constructor(private readonly baseUrl: string) {}

  /** Idempotent by `reference`. Answers within seconds. */
  public registrationNumber(reference: string, hotelCode: string, roomNumber: string, signal: AbortSignal): Promise<Registration> {
    return post(`${this.baseUrl}/pms/registration-numbers`,
      { reference, hotel_code: hotelCode, room_number: roomNumber }, signal);
  }

  /** Idempotent by `reference`. Answers within 8 minutes. */
  public keyCardSetup(reference: string, hotelCode: string, roomNumber: string, signal: AbortSignal): Promise<KeyCardSetup> {
    return post(`${this.baseUrl}/key-cards/room-setups`,
      { reference, hotel_code: hotelCode, room_number: roomNumber }, signal);
  }
}
