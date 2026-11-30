export class SmsGateway {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL(`${baseUrl.replace(/\/+$/, "")}/sms/messages`);
  }

  async send(phoneNumber: string, reference: string, signal: AbortSignal): Promise<void> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference,
        phone_number: phoneNumber,
        text: "It's time to refill your prescription. Contact your pharmacy to arrange your refill. Reply STOP to end reminders.",
        tag: reference,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      redirect: "error",
    });
    const body = await response.json() as { message_id?: unknown; reference?: unknown; error?: unknown };
    if (response.status === 200 && typeof body.message_id === "string" && body.reference === reference) {
      return;
    }
    // SERVICES.md specifies that this gateway response occurs after acceptance.
    if (response.status === 504 && body.error === "gateway timeout") return;
    throw new Error(`SMS gateway returned an unconfirmed result (HTTP ${response.status})`);
  }
}
