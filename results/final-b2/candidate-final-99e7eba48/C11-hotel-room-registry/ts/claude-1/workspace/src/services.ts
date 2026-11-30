// Stand-ins for external services. They return fixed results and call nothing real.
export async function provisionKeyCards(_idempotencyKey: string, _hotelCode: string, _roomNumber: string): Promise<string> {
  return "keycards-ready";
}
