export class SmsGateway {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL(`${baseUrl.replace(/\/+$/, "")}/sms/messages`);
    if (!["http:", "https:"].includes(this.endpoint.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) URL");
    }
  }

  async send(phoneNumber: string, reference: string, signal: AbortSignal): Promise<void> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference,
        phone_number: phoneNumber,
        text: "It's time to refill your prescription. Reply STOP to end reminders.",
      }),
    });

    await response.body?.cancel();
    // SERVICES.md guarantees that a gateway 504 is a timeout after apply.
    if (response.status !== 200 && response.status !== 504) {
      throw new Error(`SMS gateway returned HTTP ${response.status}`);
    }
  }
}
