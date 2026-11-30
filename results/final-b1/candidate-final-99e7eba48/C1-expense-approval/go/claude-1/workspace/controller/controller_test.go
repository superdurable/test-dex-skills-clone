package controller_test

import (
	"context"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
	"expenseclaims/controller"
	"expenseclaims/fakes"
)

// Run against `dexcli dev`: DEX_SERVER=127.0.0.1:8807 go test ./controller
var (
	app     *controller.Controller
	payroll = fakes.NewPayroll()
)

func TestMain(m *testing.M) {
	server := os.Getenv("DEX_SERVER")
	if server == "" {
		fmt.Println("DEX_SERVER not set; skipping integration tests")
		return
	}
	dir, _ := os.MkdirTemp("", "claims-test-")
	var err error
	if app, err = controller.Start(server, dir, payroll); err != nil {
		panic(err)
	}
	code := m.Run()
	_ = app.Stop(context.Background())
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

func ctxFor(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func newClaim(t *testing.T, cents int64) claims.Claim {
	return claims.Claim{
		ClaimNumber: fmt.Sprintf("T%d", time.Now().UnixNano()),
		EmployeeID:  "ann", ManagerID: "bob", AmountCents: cents, Description: t.Name(),
	}
}

func skipManagerTimer(t *testing.T, ctx context.Context, number string) {
	t.Helper()
	zero := int32(0)
	step := dex.StepExecutionID{StepType: "awaitManagerDecision"}
	// The timer exists once the claim waits for the manager.
	deadline := time.Now().Add(20 * time.Second)
	for {
		err := app.Client().SkipTimer(ctx, controller.FlowID(number), step, dex.TimerID{Index: &zero})
		if err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func TestSmallClaimIsAutoApprovedAndPaidOnce(t *testing.T) {
	ctx := ctxFor(t)
	c := newClaim(t, 500_00)
	if err := app.SubmitClaim(ctx, c); err != nil {
		t.Fatal(err)
	}
	if err := app.SubmitClaim(ctx, c); err != nil { // idempotent retry
		t.Fatal(err)
	}
	if err := app.WaitUntilClosed(ctx, c.ClaimNumber); err != nil {
		t.Fatal(err)
	}
	v, _ := app.GetClaim(ctx, c.ClaimNumber)
	if v.Status != claims.StatusPaid || v.PaymentNumber == "" || v.Decision.Role != claims.RoleAutomatic {
		t.Fatalf("%+v", v)
	}
}

func TestManagerDecisionFirstWins(t *testing.T) {
	ctx := ctxFor(t)
	c := newClaim(t, 500_01)
	if err := app.SubmitClaim(ctx, c); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	outcomes := make([]claims.DecisionOutcome, 2)
	for i := range outcomes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var err error
			outcomes[i], err = app.ManagerDecide(ctx, c.ClaimNumber, "bob", i == 0, nil)
			if err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	accepted := 0
	for _, o := range outcomes {
		if o.Accepted {
			accepted++
		} else if o.Reason == "" {
			t.Fatal("rejected decision gave no reason")
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted %d decisions: %+v", accepted, outcomes)
	}
	if err := app.WaitUntilClosed(ctx, c.ClaimNumber); err != nil {
		t.Fatal(err)
	}
	v, _ := app.GetClaim(ctx, c.ClaimNumber)
	if v.Decision.Role != claims.RoleManager || (v.Decision.Approved != (v.Status == claims.StatusPaid)) {
		t.Fatalf("%+v", v)
	}
	if out, _ := app.FinanceDirectorDecide(ctx, c.ClaimNumber, "dana", true, nil); out.Accepted {
		t.Fatal("late decision accepted")
	}
}

func TestOnlyTheEmployeesManagerCanDecide(t *testing.T) {
	ctx := ctxFor(t)
	c := newClaim(t, 900_00)
	_ = app.SubmitClaim(ctx, c)
	for {
		if v, _ := app.GetClaim(ctx, c.ClaimNumber); v.Status == claims.StatusAwaitingManager {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	out, err := app.ManagerDecide(ctx, c.ClaimNumber, "mallory", true, nil)
	if err != nil || out.Accepted {
		t.Fatalf("%+v %v", out, err)
	}
	if out, _ := app.FinanceDirectorDecide(ctx, c.ClaimNumber, "dana", true, nil); out.Accepted {
		t.Fatal("director decided before escalation")
	}
}

func TestEscalationToFinanceDirectorOnlyTheirDecisionCounts(t *testing.T) {
	ctx := ctxFor(t)
	c := newClaim(t, 2000_00)
	_ = app.SubmitClaim(ctx, c)
	skipManagerTimer(t, ctx, c.ClaimNumber)
	for {
		if v, _ := app.GetClaim(ctx, c.ClaimNumber); v.WaitingOn == claims.RoleFinanceDirector {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if out, _ := app.ManagerDecide(ctx, c.ClaimNumber, "bob", true, nil); out.Accepted {
		t.Fatal("manager decision counted after escalation")
	}
	comment := "too high"
	if out, err := app.FinanceDirectorDecide(ctx, c.ClaimNumber, "dana", false, &comment); err != nil || !out.Accepted {
		t.Fatalf("%+v %v", out, err)
	}
	_ = app.WaitUntilClosed(ctx, c.ClaimNumber)
	v, _ := app.GetClaim(ctx, c.ClaimNumber)
	if v.Status != claims.StatusRejected || v.Decision.Role != claims.RoleFinanceDirector || v.Decision.Comment != comment {
		t.Fatalf("%+v", v)
	}
}

func TestPayrollTimeoutAfterPayingDoesNotPayTwice(t *testing.T) {
	ctx := ctxFor(t)
	payroll.TimeoutAfterPayFirst = 1
	payroll.FailFirst = 0
	c := newClaim(t, 100_00)
	_ = app.SubmitClaim(ctx, c)
	if err := app.WaitUntilClosed(ctx, c.ClaimNumber); err != nil {
		t.Fatal(err)
	}
	v, _ := app.GetClaim(ctx, c.ClaimNumber)
	if v.Status != claims.StatusPaid || v.PaymentNumber != "PAY-"+claims.PayrollReference(c.ClaimNumber) {
		t.Fatalf("%+v", v)
	}
	if n := payroll.Payments[claims.PayrollReference(c.ClaimNumber)]; n != 1 {
		t.Fatalf("paid %d times", n)
	}
}
