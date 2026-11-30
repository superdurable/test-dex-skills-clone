/** A fake SMS gateway with fixed results. */

export class FakeSmsGateway {
  /**
   * Sends one text message. The real gateway drops a repeat with the same reference,
   * so a retry after a timeout never reaches the patient twice.
   */
  public sendText(phoneNumber: string, text: string, reference: string): string {
    console.log(`SMS to ${phoneNumber} [${reference}]: ${text}`);
    return `sms-${reference}`;
  }
}
