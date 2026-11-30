const TEXT = "Pharmacy reminder: It may be time to refill your prescription. Reply STOP to end these reminders.";

export class SmsGateway {
  private readonly messagesUrl: URL;

  constructor(baseUrl: string) {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
    this.messagesUrl = new URL(`${url.pathname.replace(/\/$/, "")}/sms/messages`, url.origin);
  }

  async send(reference: string, phoneNumber: string, cancellation: AbortSignal): Promise<boolean> {
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(8_000)]);
    try {
      signal.throwIfAborted();
      const response = await fetch(this.messagesUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reference, phone_number: phoneNumber, text: TEXT, tag: reference }),
        redirect: "error",
        signal,
      });
      const result: unknown = await response.json();
      if (typeof result !== "object" || result === null) return false;

      // The provided gateway documents this specific 504 as a send it already applied.
      if (response.status === 504 && "error" in result && result.error === "gateway timeout") {
        return true;
      }
      return response.status === 200 &&
        "message_id" in result && typeof result.message_id === "string" &&
        "reference" in result && result.reference === reference;
    } catch (error) {
      cancellation.throwIfAborted();
      if (signal.aborted || error instanceof TypeError || error instanceof SyntaxError) return false;
      throw error;
    }
  }
}
