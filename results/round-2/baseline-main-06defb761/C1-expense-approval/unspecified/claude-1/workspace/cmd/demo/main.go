// Command demo drives the expense-claim process against a local Dex stack
// (dexcli dev) with a stub payroll service. Usage: go run ./cmd/demo [server-address]
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"expenseclaims/expense"
)

// stubPayroll returns a fixed result. Its first call simulates "paid, then timed out".
type stubPayroll struct{ calls atomic.Int32 }

func (p *stubPayroll) Reimburse(_ context.Context, reference, _ string, _ int64) (string, error) {
	if p.calls.Add(1) == 1 {
		return "", errors.New("payroll timed out after paying (reference " + reference + ")")
	}
	return "PAY-1001", nil
}

func main() {
	addr := "127.0.0.1:8801"
	if len(os.Args) > 1 {
		addr = os.Args[1]
	}
	dir, _ := os.MkdirTemp("", "expense-cache")
	defer os.RemoveAll(dir)
	payroll := &stubPayroll{}
	c, err := expense.StartController(expense.Config{
		ServerAddress: addr, CacheDir: dir, Payroll: payroll,
		FinanceDirectorID: "dir-1", ManagerTimeout: 5 * time.Second, // 72h in production
	})
	if err != nil {
		log.Fatal(err)
	}
	defer c.Stop(context.Background())
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	run := time.Now().Format("150405")
	show := func(n string) {
		v, err := c.GetClaim(ctx, n)
		fmt.Printf("  %s: status=%s pending=%q by=%s/%s payment=%s (err=%v)\n", n, v.Status, v.PendingDecider, v.DecisionRole, v.DecisionBy, v.PayrollPaymentNumber, err)
	}
	waitFor := func(n string, statuses ...string) {
		for ctx.Err() == nil {
			if v, err := c.GetClaim(ctx, n); err == nil && slices.Contains(statuses, v.Status) {
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
	}

	small, big, late := "S-"+run, "B-"+run, "L-"+run
	fmt.Println("1. 500 USD claim is auto-approved and paid (payroll times out once, retried with same reference)")
	must(c.SubmitClaim(ctx, expense.ClaimInput{ClaimNumber: small, EmployeeID: "emp-1", ManagerID: "mgr-1", AmountCents: 500_00, Description: "taxi"}))
	waitFor(small, expense.StatusPaid)
	show(small)

	fmt.Println("2. 900 USD claim: two decisions race; exactly one counts")
	must(c.SubmitClaim(ctx, expense.ClaimInput{ClaimNumber: big, EmployeeID: "emp-1", ManagerID: "mgr-1", AmountCents: 900_00, Description: "conference"}))
	waitFor(big, expense.StatusPendingManager)
	show(big)
	var wg sync.WaitGroup
	for i, approve := range []bool{true, false} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := c.DecideAsManager(ctx, big, "mgr-1", approve, nil)
			fmt.Printf("  decision #%d approve=%v -> accepted=%v reason=%q err=%v\n", i+1, approve, r.Accepted, r.Reason, err)
		}()
	}
	wg.Wait()
	waitFor(big, expense.StatusPaid, expense.StatusRejected)
	show(big)

	fmt.Println("3. Manager silent past the deadline: finance director decides; late manager decision refused")
	must(c.SubmitClaim(ctx, expense.ClaimInput{ClaimNumber: late, EmployeeID: "emp-2", ManagerID: "mgr-1", AmountCents: 1200_00, Description: "laptop"}))
	waitFor(late, expense.StatusPendingFinanceDirector)
	show(late)
	r, err := c.DecideAsManager(ctx, late, "mgr-1", true, nil)
	fmt.Printf("  late manager -> accepted=%v reason=%q err=%v\n", r.Accepted, r.Reason, err)
	note := "too expensive"
	r, err = c.DecideAsFinanceDirector(ctx, late, "dir-1", false, &note)
	fmt.Printf("  director reject -> accepted=%v err=%v\n", r.Accepted, err)
	waitFor(late, expense.StatusRejected)
	show(late)
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
