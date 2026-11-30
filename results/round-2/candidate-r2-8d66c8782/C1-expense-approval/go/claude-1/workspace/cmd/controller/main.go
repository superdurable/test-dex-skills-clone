// Command controller wires the expense claim process to a Dex Server and runs a
// scripted tour of every user action against stand-in payroll.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
	"expenseclaims/controller"
)

const financeDirector = "dana.director"

// fixedPayroll stands in for the payroll service and always succeeds with a fixed number.
type fixedPayroll struct{}

func (fixedPayroll) Reimburse(_ context.Context, request claims.PayrollRequest) (string, error) {
	return "PAY-" + request.Reference, nil
}

func main() {
	address := flag.String("dex", "localhost:8801", "Dex Server address")
	run := flag.String("run", "", "unique suffix for claim numbers in this tour (default: process id)")
	flag.Parse()
	if *run == "" {
		*run = fmt.Sprint(os.Getpid())
	}
	if err := tour(*address, *run); err != nil {
		log.Fatal(err)
	}
}

func tour(address, run string) error {
	cacheDir, err := os.MkdirTemp("", "claims-cache")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	flow := claims.NewExpenseClaimFlow(fixedPayroll{}, financeDirector)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return errors.Join(err, client.Close(), cache.Close())
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return err
	}
	runErr := scenario(ctx, controller.New(client, flow), run)

	drain, cancelDrain := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancelDrain()
	stopErr := worker.Stop(drain)
	select {
	case <-workerResult:
	case <-drain.Done():
	}
	return errors.Join(runErr, stopErr, client.Close(), cache.Close())
}

func show(label string, view controller.ClaimView, err error) error {
	if err != nil {
		return fmt.Errorf("%s: %w", label, err)
	}
	out, _ := json.Marshal(view)
	fmt.Printf("%-34s %s\n", label, out)
	return nil
}

func eventually(ctx context.Context, c *controller.Controller, claimNumber, want string) (controller.ClaimView, error) {
	deadline := time.Now().Add(30 * time.Second)
	for {
		view, err := c.GetClaim(ctx, claimNumber)
		if err != nil || view.Status == want || time.Now().After(deadline) {
			return view, err
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func scenario(parent context.Context, c *controller.Controller, run string) error {
	ctx, cancel := context.WithTimeout(parent, 2*time.Minute)
	defer cancel()
	comment := "within policy"

	// 1. Small claim: approved automatically and paid.
	small := "S-" + run
	view, err := c.SubmitClaim(ctx, claims.ClaimInput{ClaimNumber: small, Employee: "erin", Manager: "mike", AmountCents: 120_00, Description: "Taxi"})
	if err := show("small claim submitted", view, err); err != nil {
		return err
	}
	view, err = eventually(ctx, c, small, claims.StatusPaid)
	if err := show("small claim", view, err); err != nil {
		return err
	}

	// 2. Large claim: manager approves; a second concurrent decision is refused.
	large := "L-" + run
	view, err = c.SubmitClaim(ctx, claims.ClaimInput{ClaimNumber: large, Employee: "erin", Manager: "mike", AmountCents: 2_400_00, Description: "Conference"})
	if err := show("large claim submitted", view, err); err != nil {
		return err
	}
	type result struct {
		receipt claims.DecisionReceipt
		err     error
	}
	results := make(chan result, 2)
	for _, approved := range []bool{true, false} {
		go func() {
			receipt, err := c.Decide(ctx, large, claims.DecisionRequest{Source: claims.SourceManager, Actor: "mike", Approved: approved, Comment: &comment})
			results <- result{receipt, err}
		}()
	}
	for range 2 {
		r := <-results
		if r.err != nil {
			return r.err
		}
		fmt.Printf("%-34s accepted=%v reason=%q\n", "concurrent manager decision", r.receipt.Accepted, r.receipt.Reason)
	}
	view, err = eventually(ctx, c, large, claims.StatusPaid)
	if view.Status != claims.StatusPaid && view.Status != claims.StatusRejected {
		view, err = eventually(ctx, c, large, claims.StatusRejected)
	}
	if err := show("large claim", view, err); err != nil {
		return err
	}

	// 3. Wrong person and wrong stage are refused, not errors.
	third := "R-" + run
	if _, err = c.SubmitClaim(ctx, claims.ClaimInput{ClaimNumber: third, Employee: "erin", Manager: "mike", AmountCents: 900_00, Description: "Laptop bag"}); err != nil {
		return err
	}
	receipt, err := c.Decide(ctx, third, claims.DecisionRequest{Source: claims.SourceManager, Actor: "someone-else", Approved: true})
	fmt.Printf("%-34s accepted=%v reason=%q\n", "decision by non-manager", receipt.Accepted, receipt.Reason)
	if err != nil {
		return err
	}
	receipt, err = c.Decide(ctx, third, claims.DecisionRequest{Source: claims.SourceFinanceDirector, Actor: financeDirector, Approved: true})
	fmt.Printf("%-34s accepted=%v reason=%q\n", "finance director too early", receipt.Accepted, receipt.Reason)
	if err != nil {
		return err
	}
	// 4. Manager rejects.
	receipt, err = c.Decide(ctx, third, claims.DecisionRequest{Source: claims.SourceManager, Actor: "mike", Approved: false, Comment: &comment})
	fmt.Printf("%-34s accepted=%v\n", "manager rejects", receipt.Accepted)
	if err != nil {
		return err
	}
	view, err = eventually(ctx, c, third, claims.StatusRejected)
	return show("rejected claim", view, err)
}
