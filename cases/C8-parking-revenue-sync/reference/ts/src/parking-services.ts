/** Fake parking meter and treasury ledger services with fixed results. */

export interface LedgerBooking {
  readonly bookingId: string;
  readonly reference: string;
  readonly amountCents: number;
}

export class FakeParkingMeterService {
  /** Sums the takings collected since the previous export; the meter system keys each period by export number. */
  public sumTakingsSincePreviousExport(agreementId: string, exportNumber: number): number {
    console.log(`summing takings of ${agreementId} for export ${exportNumber}`);
    return 1_250_000;
  }
}

export class FakeTreasuryLedger {
  /** Export numbers the ledger rejects, to exercise the operator path; empty by default. */
  public constructor(private readonly rejectedExportNumbers: ReadonlySet<number> = new Set()) {}

  /** Books an amount; repeated bookings with the same reference count as one. */
  public bookTakings(reference: string, exportNumber: number, amountCents: number): LedgerBooking {
    if (this.rejectedExportNumbers.has(exportNumber)) {
      throw new Error(`treasury ledger rejected ${reference}: account period closed`);
    }
    return { bookingId: `ledger-${reference}`, reference, amountCents };
  }
}
