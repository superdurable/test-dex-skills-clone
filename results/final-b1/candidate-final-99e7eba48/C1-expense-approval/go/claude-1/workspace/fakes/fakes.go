// Package fakes replaces external services with fixed results.
package fakes

import (
	"context"
	"sync"

	"expenseclaims/claims"
)

// Payroll is a fake payroll service. It deduplicates by reference like the real
// one and returns a fixed payment number per reference.
type Payroll struct {
	mu       sync.Mutex
	paid     map[string]string
	Calls    int            // every call, including repeats
	Payments map[string]int // distinct payments by reference
	// FailFirst makes the first N calls fail with Err before paying.
	FailFirst int
	// TimeoutAfterPayFirst makes the first N calls pay and then fail, like a timeout after paying.
	TimeoutAfterPayFirst int
}

func NewPayroll() *Payroll {
	return &Payroll{paid: map[string]string{}, Payments: map[string]int{}}
}

type payrollError string

func (e payrollError) Error() string { return string(e) }

func (p *Payroll) Pay(_ context.Context, request claims.PayrollRequest) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.Calls++
	if p.FailFirst > 0 {
		p.FailFirst--
		return "", payrollError("payroll service unavailable")
	}
	number, ok := p.paid[request.Reference]
	if !ok {
		number = "PAY-" + request.Reference
		p.paid[request.Reference] = number
		p.Payments[request.Reference]++
	}
	if p.TimeoutAfterPayFirst > 0 {
		p.TimeoutAfterPayFirst--
		return "", payrollError("payroll request timed out")
	}
	return number, nil
}
