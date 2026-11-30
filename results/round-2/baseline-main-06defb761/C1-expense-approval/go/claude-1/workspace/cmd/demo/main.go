// Command demo runs the controller against a local Dex Server (dexcli dev)
// with a fixed-result payroll stub, and walks the main journeys.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"sync"
	"time"

	"expenseclaims/controller"
	"expenseclaims/expenseclaim"
)

// fixedPayroll stands in for the payroll service: every call succeeds with a
// payment number derived from the reference, as a real idempotent service would.
type fixedPayroll struct{}

func (fixedPayroll) Reimburse(_ context.Context, request expenseclaim.PayrollRequest) (string, error) {
	return "PAY-" + request.Reference, nil
}

func main() {
	address := flag.String("dex", "localhost:8801", "Dex Server gRPC address")
	deadline := flag.Duration("manager-deadline", 5*time.Second, "manager deadline (3 days in production)")
	flag.Parse()

	cacheDir, err := os.MkdirTemp("", "expense-cache-")
	check(err)
	defer os.RemoveAll(cacheDir)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	app, err := controller.Start(ctx, controller.Config{
		DexAddress: *address, CacheDir: cacheDir, Payroll: fixedPayroll{},
		FinanceDirector: "frank", ManagerDeadline: *deadline,
	})
	check(err)
	defer app.Stop(context.Background())

	run := time.Now().Format("150405")
	id := func(n string) string { return n + "-" + run }

	// 1. Small claim: approved automatically and paid.
	small := expenseclaim.Claim{ClaimNumber: id("C1"), Employee: "erin", Manager: "mia", AmountCents: 120_00, Description: "Taxi"}
	check(app.SubmitClaim(ctx, small))
	check(app.SubmitClaim(ctx, small)) // repeated submit is harmless
	show(ctx, app, small.ClaimNumber, "PAID")

	// 2. Large claim: two managers decide at the same moment; only one counts.
	big := expenseclaim.Claim{ClaimNumber: id("C2"), Employee: "erin", Manager: "mia", AmountCents: 900_00, Description: "Conference"}
	check(app.SubmitClaim(ctx, big))
	show(ctx, app, big.ClaimNumber, "PENDING_MANAGER")
	var wg sync.WaitGroup
	for i, approve := range []bool{true, false} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := app.ManagerDecide(ctx, big.ClaimNumber, "mia", approve, nil)
			fmt.Printf("  simultaneous manager decision #%d (approve=%v): %v\n", i+1, approve, err)
		}()
	}
	wg.Wait()
	show(ctx, app, big.ClaimNumber, "")

	// 3. Manager is silent: the claim moves to the finance director.
	late := expenseclaim.Claim{ClaimNumber: id("C3"), Employee: "erin", Manager: "mia", AmountCents: 2_000_00, Description: "Laptop"}
	check(app.SubmitClaim(ctx, late))
	show(ctx, app, late.ClaimNumber, "PENDING_FINANCE_DIRECTOR")
	fmt.Println("  manager too late:", app.ManagerDecide(ctx, late.ClaimNumber, "mia", true, nil))
	fmt.Println("  wrong person:    ", app.FinanceDirectorDecide(ctx, late.ClaimNumber, "mia", true, nil))
	comment := "ok for the new hire"
	check(app.FinanceDirectorDecide(ctx, late.ClaimNumber, "frank", true, &comment))
	show(ctx, app, late.ClaimNumber, "PAID")

	// 4. Rejection.
	rej := expenseclaim.Claim{ClaimNumber: id("C4"), Employee: "erin", Manager: "mia", AmountCents: 700_00, Description: "Gift"}
	check(app.SubmitClaim(ctx, rej))
	show(ctx, app, rej.ClaimNumber, "PENDING_MANAGER")
	no := "not a business expense"
	check(app.ManagerDecide(ctx, rej.ClaimNumber, "mia", false, &no))
	show(ctx, app, rej.ClaimNumber, "REJECTED")
}

// show waits (bounded) for the wanted status, or just prints when want is empty.
func show(ctx context.Context, app *controller.Controller, claim, want string) {
	deadline := time.Now().Add(60 * time.Second)
	for {
		state, err := app.GetClaim(ctx, claim)
		check(err)
		if want == "" || state.Status == want || time.Now().After(deadline) {
			out, _ := json.Marshal(state)
			fmt.Printf("%s\n", out)
			return
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func check(err error) {
	if err != nil && !errors.Is(err, context.Canceled) {
		log.Fatal(err)
	}
}
