/** Fake external services: the consulate portal and the notification service. */

export type SecurityCheckStatus = "received" | "in review" | "approved" | "refused";

export class PortalRefusedError extends Error {
  public constructor(reference: string) {
    super(`the consulate portal refused submission ${reference}`);
    this.name = "PortalRefusedError";
  }
}

/** Stands in for the consulate portal; every call honors its abort signal. */
export class FakeConsulatePortal {
  private readonly caseNumberByReference = new Map<string, string>();
  private readonly lookupCountByCaseNumber = new Map<string, number>();
  private readonly withdrawnReferences = new Set<string>();

  /** Repeats with the same reference are one submission and return the same case number. */
  public async submitApplication(
    reference: string,
    applicationNumber: string,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    let caseNumber = this.caseNumberByReference.get(reference);
    if (caseNumber === undefined) {
      caseNumber = `CASE-${applicationNumber}`;
      this.caseNumberByReference.set(reference, caseNumber);
    }
    return caseNumber;
  }

  /** Answers received, then in review, then approved, a few lookups apart. */
  public async lookupCheckStatus(caseNumber: string, signal: AbortSignal): Promise<SecurityCheckStatus> {
    signal.throwIfAborted();
    const lookups = (this.lookupCountByCaseNumber.get(caseNumber) ?? 0) + 1;
    this.lookupCountByCaseNumber.set(caseNumber, lookups);
    if (lookups <= 2) {
      return "received";
    }
    if (lookups <= 4) {
      return "in review";
    }
    return "approved";
  }

  /** Repeats with the same reference withdraw the case once. */
  public async withdrawCase(reference: string, caseNumber: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.withdrawnReferences.has(reference)) {
      this.withdrawnReferences.add(reference);
      console.log(`withdrew consulate case ${caseNumber}`);
    }
  }
}

/** Stands in for staff and traveler notifications; a repeated key sends nothing new. */
export class FakeNotificationService {
  private readonly sentKeys = new Set<string>();

  public notifyStaff(notificationKey: string, message: string): void {
    this.sendOnce(notificationKey, `staff: ${message}`);
  }

  public notifyTraveler(notificationKey: string, traveler: string, message: string): void {
    this.sendOnce(notificationKey, `${traveler}: ${message}`);
  }

  private sendOnce(notificationKey: string, text: string): void {
    if (!this.sentKeys.has(notificationKey)) {
      this.sentKeys.add(notificationKey);
      console.log(text);
    }
  }
}
