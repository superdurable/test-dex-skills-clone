// Package controller is the minimal boundary: it starts claims, triggers every
// user action, and reads claim state. It performs no authentication; the caller
// is trusted to pass the real acting user.
package controller

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
)

// Controller wires the Worker and Client for the claim process.
type Controller struct {
	flow         *claims.ExpenseClaimFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

// Start runs a Worker and a Client against the Dex Server at address.
func Start(address, cacheDir string, payroll claims.PayrollService) (*Controller, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := claims.NewExpenseClaimFlow(payroll)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	c := &Controller{flow: flow, cache: cache, worker: worker, client: client, workerResult: make(chan error, 1)}
	go func() { c.workerResult <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, c.Stop(context.Background()))
	}
	return c, nil
}

// Stop drains the Worker, then closes the Client and cache.
func (c *Controller) Stop(ctx context.Context) error {
	stopErr := c.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-c.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, c.client.Close(), c.cache.Close())
}

// Client exposes the Dex client for tests that must skip a Timer.
func (c *Controller) Client() *dex.Client { return c.client }

// FlowID is the stable Flow ID of a claim.
func FlowID(claimNumber string) string { return "expense-claim-" + claimNumber }

// SubmitClaim starts the claim. Submitting the same claim number again is
// accepted as the same request; a different claim with that number is not.
func (c *Controller) SubmitClaim(ctx context.Context, claim claims.Claim) error {
	if strings.TrimSpace(claim.ClaimNumber) == "" || strings.Contains(claim.ClaimNumber, "/") {
		return errors.New("claim number is required and must not contain '/'")
	}
	if claim.EmployeeID == "" || claim.ManagerID == "" || claim.Description == "" {
		return errors.New("employee, manager and description are required")
	}
	if claim.AmountCents <= 0 {
		return errors.New("amount must be positive")
	}
	requestID := "submit-" + claim.ClaimNumber
	_, err := c.client.StartFlow(ctx, c.flow, FlowID(claim.ClaimNumber), claim, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		return fmt.Errorf("claim number %s is already in use", claim.ClaimNumber)
	}
	return err
}

// ManagerDecide records the manager's decision. The outcome says whether it counted.
func (c *Controller) ManagerDecide(ctx context.Context, claimNumber, managerID string, approve bool, comment *string) (claims.DecisionOutcome, error) {
	return c.decide(ctx, claimNumber, c.flow.SubmitManagerDecision, claims.DecisionInput{DeciderID: managerID, Approve: approve, Comment: comment})
}

// FinanceDirectorDecide records the finance director's decision.
func (c *Controller) FinanceDirectorDecide(ctx context.Context, claimNumber, directorID string, approve bool, comment *string) (claims.DecisionOutcome, error) {
	return c.decide(ctx, claimNumber, c.flow.SubmitFinanceDirectorDecision, claims.DecisionInput{DeciderID: directorID, Approve: approve, Comment: comment})
}

type decisionRPC = func(dex.Context, claims.DecisionInput) (*dex.RPCResult[claims.DecisionOutcome], error)

func (c *Controller) decide(ctx context.Context, claimNumber string, rpc decisionRPC, input claims.DecisionInput) (claims.DecisionOutcome, error) {
	for attempt := 0; ; attempt++ {
		var outcome claims.DecisionOutcome
		err := c.client.InvokeRPC(ctx, FlowID(claimNumber), rpc, input, &outcome)
		var conflict *dex.RPCLockConflictError
		var notActive *dex.FlowNotActiveOrNotFoundError
		var notFound *dex.FlowNotFoundError
		var closing *dex.FlowClosingError
		switch {
		case err == nil:
			return outcome, nil
		case errors.As(err, &conflict) && attempt < 20:
			// Another decision or the deadline is being applied right now. Try again:
			// the retry will see which of them counted.
			select {
			case <-time.After(100 * time.Millisecond):
			case <-ctx.Done():
				return claims.DecisionOutcome{}, ctx.Err()
			}
		case errors.As(err, &notActive), errors.As(err, &closing):
			return claims.DecisionOutcome{Reason: "decision not accepted: the claim is already closed or does not exist"}, nil
		case errors.As(err, &notFound):
			return claims.DecisionOutcome{Reason: "decision not accepted: no such claim"}, nil
		default:
			return claims.DecisionOutcome{}, err
		}
	}
}

// ClaimView is what employees, managers and the finance director see.
type ClaimView struct {
	ClaimNumber string
	Status      string // submitting, awaiting-manager, awaiting-finance-director, approved, rejected, paid
	// WaitingOn is "manager", "finance_director", "payroll" (approved, not yet paid) or "" when nothing is pending.
	WaitingOn     string
	Claim         claims.Claim
	Decision      *claims.DecisionRecord
	PaymentNumber string // set once paid
}

// GetClaim reads committed state; it works while the claim runs and after it closes.
func (c *Controller) GetClaim(ctx context.Context, claimNumber string) (ClaimView, error) {
	var (
		status   string
		claim    claims.Claim
		decision claims.DecisionRecord
		payment  string
	)
	result, err := c.client.GetAttributes(ctx, FlowID(claimNumber),
		dex.ReadAttribute(claims.ClaimStatus, &status),
		dex.ReadAttribute(claims.ClaimRecord, &claim),
		dex.ReadAttribute(claims.ClaimDecision, &decision),
		dex.ReadAttribute(claims.PaymentNumber, &payment),
	)
	if err != nil {
		return ClaimView{}, err
	}
	view := ClaimView{ClaimNumber: claimNumber, Status: status, Claim: claim, PaymentNumber: payment}
	if !result.IsSet(claims.ClaimStatus) {
		view.Status = "submitting"
	}
	if result.IsSet(claims.ClaimDecision) {
		view.Decision = &decision
	}
	switch view.Status {
	case claims.StatusAwaitingManager:
		view.WaitingOn = claims.RoleManager
	case claims.StatusAwaitingFinanceDirector:
		view.WaitingOn = claims.RoleFinanceDirector
	case claims.StatusApproved:
		view.WaitingOn = "payroll"
	}
	return view, nil
}

// WaitUntilClosed waits for the claim's process to finish (paid or rejected).
func (c *Controller) WaitUntilClosed(ctx context.Context, claimNumber string) error {
	for {
		_, err := c.client.WaitForFlow(ctx, FlowID(claimNumber), dex.WaitForFlowOptions{})
		var poll *dex.LongPollTimeoutError
		if errors.As(err, &poll) {
			continue
		}
		return err
	}
}
