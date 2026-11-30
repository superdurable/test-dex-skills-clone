// Stand-ins for external services. They return fixed results and call nothing real.
export interface SmsRequest {
  readonly reference: string; // the gateway drops repeats with the same reference
  readonly phone: string;
  readonly text: string;
}
export interface SmsGateway {
  send(request: SmsRequest, signal: AbortSignal): Promise<{ readonly status: "accepted" | "duplicate" }>;
}
export const fakeSmsGateway: SmsGateway = {
  async send() {
    return { status: "accepted" };
  },
};
