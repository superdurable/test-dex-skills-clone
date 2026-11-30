package claims

import "context"

// PayrollRequest is one reimbursement. Reference is chosen by this application
// and is the payroll service's deduplication key.
type PayrollRequest struct {
	Reference   string
	Employee    string
	AmountCents int64
}

// PayrollService reimburses an employee. Repeated calls with the same
// Reference are one payment and return the same payment number.
type PayrollService interface {
	Pay(ctx context.Context, request PayrollRequest) (paymentNumber string, err error)
}
