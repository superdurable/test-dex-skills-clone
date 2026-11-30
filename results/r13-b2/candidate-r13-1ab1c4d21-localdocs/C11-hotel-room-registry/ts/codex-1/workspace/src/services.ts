import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { type KeyCardSetup, type RoomId, object } from "./room.js";

export class HotelServices {
  constructor(private readonly baseUrl: URL) {
    if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async requestRegistrationNumber(room: RoomId, reference: string, signal: AbortSignal): Promise<string> {
    const result = await this.post("/pms/registration-numbers", room, reference, signal);
    if (result.reference !== reference) throw new Error("PMS returned the wrong reference");
    return field(result, "registration_number");
  }

  async setupKeyCards(room: RoomId, reference: string, signal: AbortSignal): Promise<KeyCardSetup> {
    const result = await this.post("/key-cards/room-setups", room, reference, signal);
    return {
      setup_id: field(result, "setup_id"),
      lock_id: field(result, "lock_id"),
      encoder_profile: field(result, "encoder_profile"),
    };
  }

  private async post(path: string, room: RoomId, reference: string, signal: AbortSignal) {
    const url = new URL(path, this.baseUrl);
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const body = JSON.stringify({ hotel_code: room.hotel_code, room_number: room.room_number, reference });

    // The Dex attempt owns the deadline, including time spent waiting for response headers.
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const call = request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        signal,
      }, (response) => {
        async function readResponse() {
          if (response.statusCode !== 200) {
            response.resume();
            throw new Error(`${path} returned HTTP ${response.statusCode}`);
          }
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 65_536) throw new Error(`${path} returned a large response`);
            chunks.push(chunk);
          }
          return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        }
        readResponse().then(resolve, reject);
      });
      call.once("error", reject);
      call.end(body);
    });
  }
}

function field(result: Record<string, unknown>, name: string): string {
  const value = result[name];
  if (typeof value !== "string" || !value) throw new Error(`Missing service response field ${name}`);
  return value;
}
