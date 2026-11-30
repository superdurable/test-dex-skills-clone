/** Fake key-card system with a fixed result; a real setup takes several minutes. */

export interface KeyCardSetupRequest {
  /** Idempotency reference: the same room always sends the same reference. */
  readonly reference: string;
  readonly hotelCode: string;
  readonly roomNumber: string;
}

export interface KeyCardSetup {
  readonly reference: string;
  readonly lockId: string;
  readonly encoderProfile: string;
}

export class FakeKeyCardService {
  /**
   * Sets up the room's door lock and card encoder; a repeated reference returns the same result.
   * The signal ends the request, as a real HTTP client would when Dex cancels the attempt.
   */
  public async setUpRoomKeyCards(request: KeyCardSetupRequest, signal: AbortSignal): Promise<KeyCardSetup> {
    signal.throwIfAborted();
    console.log(`key-card setup for ${request.hotelCode}/${request.roomNumber} [${request.reference}]`);
    return {
      reference: request.reference,
      lockId: `LOCK-${request.hotelCode}-${request.roomNumber}`,
      encoderProfile: "standard-guest",
    };
  }
}
