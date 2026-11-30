import { Agent, fetch } from "undici";
import { object, type KeyCardSetup, type RoomId } from "./room.js";

export const PMS_HTTP_TIMEOUT_MS = 15_000;
export const KEY_CARD_HTTP_TIMEOUT_MS = 8 * 60_000 + 15_000;

export class HotelServices {
  private readonly dispatcher = new Agent({
    connectTimeout: 5_000,
    headersTimeout: KEY_CARD_HTTP_TIMEOUT_MS,
    bodyTimeout: KEY_CARD_HTTP_TIMEOUT_MS,
  });

  constructor(private readonly baseUrl: URL) {}

  async close(): Promise<void> {
    await this.dispatcher.destroy();
  }

  async registerRoom(room: RoomId, reference: string, signal: AbortSignal): Promise<string> {
    const result = await this.post("/pms/registration-numbers", room, reference, signal, PMS_HTTP_TIMEOUT_MS);
    if (result.reference !== reference) throw new Error("PMS returned a different reference.");
    return responseField(result, "registration_number");
  }

  async setupKeyCards(room: RoomId, reference: string, signal: AbortSignal): Promise<KeyCardSetup> {
    const result = await this.post("/key-cards/room-setups", room, reference, signal, KEY_CARD_HTTP_TIMEOUT_MS);
    return {
      setupId: responseField(result, "setup_id"),
      lockId: responseField(result, "lock_id"),
      encoderProfile: responseField(result, "encoder_profile"),
    };
  }

  private async post(path: string, room: RoomId, reference: string, signal: AbortSignal, timeoutMs: number) {
    const response = await fetch(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference, hotel_code: room.hotelCode, room_number: room.roomNumber }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      dispatcher: this.dispatcher,
      redirect: "error",
    });
    const result = object(await response.json());
    if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}.`);
    return result;
  }
}

function responseField(result: Record<string, unknown>, name: string): string {
  const value = result[name];
  if (typeof value !== "string" || !value || value.includes("\u0000") || !value.isWellFormed()) {
    throw new Error(`Provider response has an invalid ${name}.`);
  }
  return value;
}
