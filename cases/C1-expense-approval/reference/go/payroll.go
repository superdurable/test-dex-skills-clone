package expenseclaims

import (
	"fmt"
	"sync"
)

// FakePayrollService pays once per caller-chosen reference and returns a fixed payment number.
type FakePayrollService struct {
	mu                  sync.Mutex
	paymentsByReference map[string]string
}

func NewFakePayrollService() *FakePayrollService {
	return &FakePayrollService{paymentsByReference: map[string]string{}}
}

// Reimburse pays a claim once per reference and returns the payment number.
func (service *FakePayrollService) Reimburse(claimNumber string, amountUSD float64, reference string) (string, error) {
	service.mu.Lock()
	defer service.mu.Unlock()
	if existing, found := service.paymentsByReference[reference]; found {
		return existing, nil
	}
	paymentNumber := "PAY-" + claimNumber
	service.paymentsByReference[reference] = paymentNumber
	fmt.Printf("payroll paid %.2f USD for %s (reference %s)\n", amountUSD, claimNumber, reference)
	return paymentNumber, nil
}
