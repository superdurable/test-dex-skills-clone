/** The external key-card system. Replaced here by a function with a fixed result. */
export interface KeyCardService {
  /** Takes minutes in production. Idempotent for one idempotencyKey. */
  setUpKeyCards(hotelCode: string, roomNumber: string, idempotencyKey: string): Promise<string>;
}

export function createFakeKeyCardService(): KeyCardService & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async setUpKeyCards(hotelCode, roomNumber, idempotencyKey) {
      calls.push(idempotencyKey);
      return `keycards-ready:${hotelCode}-${roomNumber}`;
    },
  };
}
