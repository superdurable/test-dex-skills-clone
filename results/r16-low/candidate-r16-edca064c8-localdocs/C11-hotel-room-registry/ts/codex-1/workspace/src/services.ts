import { request } from "undici";
import { fieldText, object, type KeyCardSetup, type RoomIdentity } from "./room.js";

export class RoomServices {
  constructor(private readonly baseUrl: URL) {}

  async registrationNumber(room: RoomIdentity, reference: string, signal: AbortSignal): Promise<string> {
    const result = await this.post("pms/registration-numbers", room, reference, 12_000, signal);
    if (result.reference !== reference) throw new Error("PMS returned a different reference");
    return fieldText(result.registration_number, "registration_number", 256);
  }

  async setupKeyCards(room: RoomIdentity, reference: string, signal: AbortSignal): Promise<KeyCardSetup> {
    const result = await this.post("key-cards/room-setups", room, reference, 500_000, signal);
    return {
      setupId: fieldText(result.setup_id, "setup_id", 256),
      lockId: fieldText(result.lock_id, "lock_id", 256),
      encoderProfile: fieldText(result.encoder_profile, "encoder_profile", 256),
    };
  }

  private async post(
    path: string, room: RoomIdentity, reference: string, timeoutMs: number, signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const response = await request(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference, hotel_code: room.hotelCode, room_number: room.roomNumber }),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (response.statusCode !== 200) {
      await response.body.dump();
      throw new Error(`Provider ${path} returned HTTP ${response.statusCode}`);
    }
    return object(await response.body.json());
  }
}
