// External services replaced by functions that return fixed results.

export interface TakingsWindow {
  /** Exclusive lower marker: the export number of the last export whose window was closed. */
  readonly fromExport: number;
  /** Inclusive upper marker: the export number being run. */
  readonly toExport: number;
}

export interface TakingsService {
  sumTakings(window: TakingsWindow, signal: AbortSignal): Promise<number>;
}

export interface LedgerBooking {
  /** Caller-chosen reference; the ledger treats repeated bookings with it as one. */
  readonly reference: string;
  readonly amountCents: number;
}

export interface LedgerService {
  book(booking: LedgerBooking, signal: AbortSignal): Promise<{ readonly bookingId: string }>;
}

/** Fixed result: every window holds 1,250.00 of takings. */
export const fixedTakingsService: TakingsService = {
  async sumTakings() {
    return 125_000;
  },
};

/** Fixed result: the ledger accepts every booking. */
export const fixedLedgerService: LedgerService = {
  async book(booking) {
    return { bookingId: `booking-${booking.reference}` };
  },
};

/**
 * Fixed result for demos of the failure path: the ledger rejects bookings whose
 * reference ends with one of the given suffixes (for example ":export-2") until
 * `heal()` is called.
 */
export function createRejectingLedgerService(rejectedSuffixes: readonly string[]) {
  let healed = false;
  const accepted = new Set<string>();
  const service: LedgerService = {
    async book(booking) {
      if (!healed && rejectedSuffixes.some((suffix) => booking.reference.endsWith(suffix))) {
        throw new Error(`ledger rejected ${booking.reference}: period closed`);
      }
      accepted.add(booking.reference);
      return { bookingId: `booking-${booking.reference}` };
    },
  };
  return { service, heal: () => { healed = true; }, acceptedReferences: () => [...accepted] };
}
