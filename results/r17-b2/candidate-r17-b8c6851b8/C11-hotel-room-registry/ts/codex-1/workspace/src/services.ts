import { object, type KeyCardSetup, type RoomId } from "./model.js";

export class RoomServices {
  constructor(private readonly baseUrl: URL) {}

  async registrationNumber(room: RoomId, reference: string, signal: AbortSignal): Promise<string> {
    const response = await this.post("pms/registration-numbers", room, reference, signal, 12_000);
    if (response.reference !== reference) throw new Error("Unexpected PMS reference");
    return requiredString(response.registration_number, "registration_number");
  }

  async setupKeyCards(room: RoomId, reference: string, signal: AbortSignal): Promise<KeyCardSetup> {
    const response = await this.post("key-cards/room-setups", room, reference, signal, 9 * 60_000);
    return {
      setupId: requiredString(response.setup_id, "setup_id"),
      lockId: requiredString(response.lock_id, "lock_id"),
      encoderProfile: requiredString(response.encoder_profile, "encoder_profile"),
    };
  }

  private async post(
    path: string, room: RoomId, reference: string, signal: AbortSignal, timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ reference, hotel_code: room.hotelCode, room_number: room.roomNumber }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${path} returned HTTP ${response.status}`);
    }
    return object(await response.json());
  }
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`Missing ${name} in service response`);
  return value;
}
