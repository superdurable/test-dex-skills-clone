package claims

import "context"

// PayrollRequest asks the payroll service to reimburse one claim.
// Reference is chosen by the caller; the payroll service treats repeated
// calls with the same reference as one payment.
type PayrollRequest struct {
	Reference   string
	Employee    string
	AmountCents int64
	Description string
}

// PayrollService is the external payroll boundary. It may time out after it
// has already paid, and it may be down for hours.
type PayrollService interface {
	Reimburse(ctx context.Context, request PayrollRequest) (paymentNumber string, err error)
}

// FixedPayroll replaces the real payroll service: it always succeeds and
// returns a payment number derived only from the reference, which is also what
// an idempotent payroll service does for a repeated reference.
type FixedPayroll struct{}

func (FixedPayroll) Reimburse(_ context.Context, request PayrollRequest) (string, error) {
	return "PAY-" + request.Reference, nil
}
