/** Fake property management system with a fixed result; a real call answers within a few seconds. */

import { createHash } from "node:crypto";

export interface RoomRegistrationNumberRequest {
  /** Idempotency reference: the same reference always returns the same registration number. */
  readonly reference: string;
  readonly hotelCode: string;
  readonly roomNumber: string;
}

export class FakePropertyManagementSystem {
  /**
   * Issues the room's registration number; a repeated reference returns the same number.
   * The signal ends the request, as a real HTTP client would when Dex cancels the attempt.
   */
  public async issueRoomRegistrationNumber(
    request: RoomRegistrationNumberRequest,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    console.log(`property system registration for ${request.hotelCode}/${request.roomNumber} [${request.reference}]`);
    const digest = createHash("sha256").update(request.reference).digest("hex");
    return `PMS-${digest.slice(0, 10).toUpperCase()}`;
  }
}
