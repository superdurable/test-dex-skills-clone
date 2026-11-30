package controller_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
	"expenseclaims/controller"
)

// Needs a Dex Server: `dexcli dev`, or set DEX_ADDRESS.

// flakyPayroll pays by reference exactly once, but loses the first answer of every
// payment (timeout after paying) and is down for its first `outage` calls.
type flakyPayroll struct {
	mu     sync.Mutex
	paid   map[string]string
	calls  int
	outage int
}

func (p *flakyPayroll) Reimburse(_ context.Context, r claims.PayrollRequest) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls++
	if p.calls <= p.outage {
		return "", errors.New("payroll unavailable")
	}
	first := false
	if _, ok := p.paid[r.Reference]; !ok {
		p.paid[r.Reference] = fmt.Sprintf("PAY-%d", len(p.paid)+1)
		first = true
	}
	if first {
		return "", context.DeadlineExceeded // paid, but the caller never heard
	}
	return p.paid[r.Reference], nil
}

func setup(t *testing.T, payroll claims.PayrollService) (*controller.Controller, *dex.Client) {
	t.Helper()
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "localhost:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: t.TempDir(), MaxBytes: 1 << 26})
	if err != nil {
		t.Fatal(err)
	}
	flow := claims.NewExpenseClaimFlow(payroll, "dana")
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		t.Fatal(err)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 8}})
	if err != nil {
		t.Fatal(err)
	}
	go worker.Start()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		drain, c := context.WithTimeout(context.Background(), 10*time.Second)
		defer c()
		worker.Stop(drain)
		client.Close()
		cache.Close()
	})
	return controller.New(client, flow), client
}

func waitStatus(t *testing.T, c *controller.Controller, claim, want string) controller.ClaimView {
	t.Helper()
	ctx := context.Background()
	for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		view, err := c.GetClaim(ctx, claim)
		if err == nil && view.Status == want {
			return view
		}
	}
	view, _ := c.GetClaim(ctx, claim)
	t.Fatalf("claim %s: want %s, have %+v", claim, want, view)
	return view
}

func TestEscalationToFinanceDirectorAndSinglePayment(t *testing.T) {
	payroll := &flakyPayroll{paid: map[string]string{}, outage: 1}
	c, client := setup(t, payroll)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	number := fmt.Sprintf("T-%d", time.Now().UnixNano())

	view, err := c.SubmitClaim(ctx, claims.ClaimInput{ClaimNumber: number, Employee: "erin", Manager: "mike", AmountCents: 500_01, Description: "just over"})
	if err != nil || view.Status != claims.StatusPendingManager || view.PendingDecider != "mike" {
		t.Fatalf("submit: %+v %v", view, err)
	}
	// Idempotent resubmission is fine; a different claim under the same number is not.
	if _, err := c.SubmitClaim(ctx, claims.ClaimInput{ClaimNumber: number, Employee: "erin", Manager: "mike", AmountCents: 500_01, Description: "just over"}); err != nil {
		t.Fatalf("resubmit: %v", err)
	}
	if _, err := c.SubmitClaim(ctx, claims.ClaimInput{ClaimNumber: number, Employee: "erin", Manager: "mike", AmountCents: 999_99, Description: "other"}); !errors.Is(err, controller.ErrClaimConflict) {
		t.Fatalf("conflicting submit: %v", err)
	}

	// The manager does not decide: skip the real three-day Timer.
	zero := int32(0) // the only Timer of the step
	if err := client.SkipTimer(ctx, "expense-claim-"+number, dex.StepExecutionID{StepType: "awaitManagerDecision"}, dex.TimerID{Index: &zero}); err != nil {
		t.Fatal(err)
	}
	view = waitStatus(t, c, number, claims.StatusPendingFinanceDirector)
	if view.PendingDecider != "dana" {
		t.Fatalf("decider: %+v", view)
	}
	// After escalation the manager no longer counts.
	receipt, err := c.Decide(ctx, number, claims.DecisionRequest{Source: claims.SourceManager, Actor: "mike", Approved: true})
	if err != nil || receipt.Accepted {
		t.Fatalf("late manager decision: %+v %v", receipt, err)
	}
	receipt, err = c.Decide(ctx, number, claims.DecisionRequest{Source: claims.SourceFinanceDirector, Actor: "dana", Approved: true})
	if err != nil || !receipt.Accepted {
		t.Fatalf("director decision: %+v %v", receipt, err)
	}
	view = waitStatus(t, c, number, claims.StatusPaid)
	if view.PaymentNumber != "PAY-1" || view.Decision.Source != claims.SourceFinanceDirector {
		t.Fatalf("paid: %+v", view)
	}
	if len(payroll.paid) != 1 {
		t.Fatalf("payments: %v", payroll.paid)
	}
}
