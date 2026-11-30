// External services are replaced by functions with fixed results.

export interface SmsRequest {
  /** Caller-chosen reference. The gateway drops repeats with the same reference. */
  readonly reference: string;
  readonly toPhone: string;
  readonly body: string;
}
export interface SmsResult {
  readonly status: "accepted" | "duplicate-dropped";
}
export interface SmsGateway {
  send(request: SmsRequest, signal: AbortSignal): Promise<SmsResult>;
}

/** Fixed-result stand-in for the SMS gateway. */
export const fixedSmsGateway: SmsGateway = {
  async send(): Promise<SmsResult> {
    return { status: "accepted" };
  },
};
