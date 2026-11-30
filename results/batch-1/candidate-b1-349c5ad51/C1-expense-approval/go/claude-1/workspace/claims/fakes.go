package claims

import "context"

// FakePayroll replaces the real payroll service with a fixed result.
type FakePayroll struct{}

func (FakePayroll) Pay(_ context.Context, _ string, _ string, _ int64) (string, error) {
	return "PAY-0001", nil
}
