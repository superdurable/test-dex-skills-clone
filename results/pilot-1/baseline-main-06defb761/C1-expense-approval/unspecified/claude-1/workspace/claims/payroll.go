package claims

import "context"

// PayrollService is the external payroll system. It treats repeated calls with
// the same reference as one payment, may time out after it has already paid,
// and may be down for hours.
type PayrollService interface {
	// Reimburse pays amountCents (US cents) to the employee and returns the
	// payroll payment number. reference is chosen by the caller.
	Reimburse(ctx context.Context, reference string, employeeID string, amountCents int64) (paymentNumber string, err error)
}

// FixedPayroll replaces the real payroll service: every call succeeds with a
// payment number derived from the reference, as the real service would for a
// repeated reference.
type FixedPayroll struct{}

func (FixedPayroll) Reimburse(_ context.Context, reference string, _ string, _ int64) (string, error) {
	return "PAYROLL-" + reference, nil
}
