export interface SmsSender {
  send(args: { reference: string; phoneNumber: string; text: string; tag: string; signal?: AbortSignal }): Promise<string>;
}

/** Calls the provided SMS gateway. The caller-chosen reference makes repeats safe. */
export class HttpSmsGateway implements SmsSender {
  public constructor(private readonly baseUrl: string) {}

  public async send(args: { reference: string; phoneNumber: string; text: string; tag: string; signal?: AbortSignal }): Promise<string> {
    const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(args.signal ? [args.signal] : [])]);
    const response = await fetch(`${this.baseUrl}/sms/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reference: args.reference, phone_number: args.phoneNumber, text: args.text, tag: args.tag }),
      signal,
    });
    const body = (await response.json().catch(() => ({}))) as { message_id?: string; error?: string };
    if (!response.ok || typeof body.message_id !== "string") {
      // Includes the 504 timeout-after-apply: the retry reuses the same reference and is dropped by the gateway.
      throw new Error(`sms gateway ${response.status}: ${body.error ?? "unexpected response"}`);
    }
    return body.message_id;
  }
}
