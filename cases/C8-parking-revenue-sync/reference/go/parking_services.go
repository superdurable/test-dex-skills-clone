package parkingrevenuesync

import "fmt"

// LedgerBooking is the treasury ledger's receipt for one booking.
type LedgerBooking struct {
	BookingID   string
	Reference   string
	AmountCents int64
}

// FakeParkingMeterService returns fixed takings.
type FakeParkingMeterService struct{}

// SumTakingsSincePreviousExport sums the takings since the previous export; the meter system keys each period by export number.
func (FakeParkingMeterService) SumTakingsSincePreviousExport(agreementID string, exportNumber int) (int64, error) {
	fmt.Printf("summing takings of %s for export %d\n", agreementID, exportNumber)
	return 1_250_000, nil
}

// FakeTreasuryLedger accepts every booking except the export numbers it is told to reject.
type FakeTreasuryLedger struct {
	RejectedExportNumbers map[int]bool
}

// BookTakings books an amount; repeated bookings with the same reference count as one.
func (ledger FakeTreasuryLedger) BookTakings(reference string, exportNumber int, amountCents int64) (LedgerBooking, error) {
	if ledger.RejectedExportNumbers[exportNumber] {
		return LedgerBooking{}, fmt.Errorf("treasury ledger rejected %s: account period closed", reference)
	}
	return LedgerBooking{BookingID: "ledger-" + reference, Reference: reference, AmountCents: amountCents}, nil
}
