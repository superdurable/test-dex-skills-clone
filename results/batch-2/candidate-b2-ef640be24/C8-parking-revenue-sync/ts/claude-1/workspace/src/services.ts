// External services replaced by functions that return fixed results.
// No real parking-meter or treasury-ledger service is called.

export interface TakingsResult {
  readonly amountCents: number;
  /** Position in the meter data up to which the takings are summed. */
  readonly upToCursor: string;
}

export interface MeterTakings {
  /** Sums the takings after `sinceCursor`. Same cursor in, same result out. */
  collectTakings(sinceCursor: string): Promise<TakingsResult>;
}

export interface LedgerBookingRequest {
  /** Caller-chosen reference. The ledger treats repeated bookings with it as one. */
  readonly reference: string;
  readonly amountCents: number;
}

export interface LedgerBooking {
  readonly bookingId: string;
}

export interface TreasuryLedger {
  bookExport(request: LedgerBookingRequest): Promise<LedgerBooking>;
}

export class LedgerRejectedError extends Error {}

/** Fixed takings: every export collects 125.00 and moves the cursor by one. */
export const fixedMeterTakings: MeterTakings = {
  async collectTakings(sinceCursor) {
    return { amountCents: 12_500, upToCursor: String(Number(sinceCursor) + 1) };
  },
};

/**
 * Fixed ledger. It books every reference once (a repeated reference returns the
 * first booking). References in `rejectedReferences` are rejected, which
 * lets the controller demo simulate "the operator fixed the problem" by
 * clearing the set.
 */
export class FixedTreasuryLedger implements TreasuryLedger {
  public readonly rejectedReferences = new Set<string>();
  public readonly bookings = new Map<string, LedgerBooking>();
  public callCount = 0;

  public async bookExport(request: LedgerBookingRequest): Promise<LedgerBooking> {
    this.callCount += 1;
    const existing = this.bookings.get(request.reference);
    if (existing !== undefined) {
      return existing;
    }
    if (this.rejectedReferences.has(request.reference)) {
      throw new LedgerRejectedError(`ledger rejected ${request.reference}: period closed`);
    }
    const booking = { bookingId: `booking-${request.reference}` };
    this.bookings.set(request.reference, booking);
    return booking;
  }
}
