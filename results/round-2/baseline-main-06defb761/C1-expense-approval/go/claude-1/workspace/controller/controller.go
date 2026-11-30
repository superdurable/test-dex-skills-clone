// Package controller is the minimal application boundary: it starts the
// worker and client, starts claims, triggers the manager and finance-director
// decisions, and reads claim state. It is the trusted boundary, so it checks
// who may decide before it calls the Flow.
package controller

import (
	"context"
	"errors"
	"fmt"
	"time"

	"expenseclaims/expenseclaim"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	ErrInvalidClaim        = errors.New("invalid claim")
	ErrClaimNotFound       = errors.New("claim not found")
	ErrClaimExists         = errors.New("a different claim with this claim number already exists")
	ErrNotAuthorized       = errors.New("not authorized to decide this claim")
	ErrDecisionNotAccepted = errors.New("your decision was not accepted")
)

// Config configures the Controller.
type Config struct {
	DexAddress      string // Dex Server gRPC address
	CacheDir        string
	Payroll         expenseclaim.PayrollService
	FinanceDirector string        // the one user who may decide as finance director
	ManagerDeadline time.Duration // zero means three days
}

// Decision records who decided as what, for state readers.
type Decision struct {
	Role    string `json:"role"` // automatic, manager, or finance-director
	By      string `json:"by,omitempty"`
	Comment string `json:"comment,omitempty"`
}

// ClaimState is what employees, managers and the finance director see.
type ClaimState struct {
	ClaimNumber string `json:"claimNumber"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
	// Status is SUBMITTED, PENDING_MANAGER, PENDING_FINANCE_DIRECTOR, APPROVED (awaiting
	// payment), REJECTED, or PAID.
	Status string `json:"status"`
	// PendingDecider is the manager or "finance-director" while a decision is needed, else empty.
	PendingDecider string    `json:"pendingDecider,omitempty"`
	Decision       *Decision `json:"decision,omitempty"`
	PaymentNumber  string    `json:"paymentNumber,omitempty"`
}

type Controller struct {
	cfg          Config
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	flow         *expenseclaim.ExpenseClaimFlow
	workerResult chan error
}

// Start builds the Worker and Client and waits until the Worker is registered.
func Start(ctx context.Context, cfg Config) (*Controller, error) {
	if cfg.FinanceDirector == "" || cfg.Payroll == nil {
		return nil, errors.New("finance director and payroll service are required")
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cfg.CacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := expenseclaim.NewExpenseClaimFlow(cfg.Payroll, cfg.ManagerDeadline)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: cfg.DexAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: cfg.DexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	c := &Controller{cfg: cfg, cache: cache, worker: worker, client: client, flow: flow, workerResult: make(chan error, 1)}
	go func() { c.workerResult <- worker.Start() }()
	registered, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(registered); err != nil {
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

// SubmitClaim starts the claim process. It is safe to repeat with the same
// claim: a repeat returns success. A different claim under the same claim
// number returns ErrClaimExists.
func (c *Controller) SubmitClaim(ctx context.Context, claim expenseclaim.Claim) error {
	if claim.ClaimNumber == "" || claim.Employee == "" || claim.Manager == "" || claim.AmountCents <= 0 {
		return fmt.Errorf("%w: claim number, employee, manager and a positive amount are required", ErrInvalidClaim)
	}
	requestID := "submit-" + claim.ClaimNumber
	_, err := c.client.StartFlow(ctx, c.flow, expenseclaim.FlowID(claim.ClaimNumber), claim, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		return ErrClaimExists
	}
	return err
}

// ManagerDecide lets the claim's own manager approve or reject it.
func (c *Controller) ManagerDecide(ctx context.Context, claimNumber, actor string, approve bool, comment *string) error {
	state, err := c.GetClaim(ctx, claimNumber)
	if err != nil {
		return err
	}
	if actor == "" || actor != state.Manager {
		return ErrNotAuthorized
	}
	return c.decide(ctx, claimNumber, c.flow.DecideAsManager, expenseclaim.Decision{Approve: approve, Comment: comment, DecidedBy: actor})
}

// FinanceDirectorDecide lets the finance director approve or reject a claim.
func (c *Controller) FinanceDirectorDecide(ctx context.Context, claimNumber, actor string, approve bool, comment *string) error {
	if actor == "" || actor != c.cfg.FinanceDirector {
		return ErrNotAuthorized
	}
	return c.decide(ctx, claimNumber, c.flow.DecideAsFinanceDirector, expenseclaim.Decision{Approve: approve, Comment: comment, DecidedBy: actor})
}

type decideRPC = func(dex.Context, expenseclaim.Decision) (*dex.RPCResult[dex.None], error)

func (c *Controller) decide(ctx context.Context, claimNumber string, rpc decideRPC, decision expenseclaim.Decision) error {
	for attempt := 0; ; attempt++ {
		err := c.client.InvokeRPC(ctx, expenseclaim.FlowID(claimNumber), rpc, decision, nil)
		var conflict *dex.RPCLockConflictError
		if errors.As(err, &conflict) && attempt < 5 { // the other decider holds the lock; try again
			select {
			case <-time.After(100 * time.Millisecond):
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return classifyDecisionError(err)
	}
}

func classifyDecisionError(err error) error {
	if err == nil {
		return nil
	}
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		return ErrClaimNotFound
	}
	// The claim finished (paid or rejected) before this decision arrived.
	var closed *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if errors.As(err, &closed) || errors.As(err, &closing) {
		return fmt.Errorf("%w: the claim is already closed", ErrDecisionNotAccepted)
	}
	var invocation *dex.WorkerInvocationError
	if errors.As(err, &invocation) && invocation.Worker != nil &&
		invocation.Worker.Code == expenseclaim.DecisionNotAcceptedCode {
		return fmt.Errorf("%w: %s", ErrDecisionNotAccepted, invocation.Worker.Detail)
	}
	return err
}

// GetClaim reads the committed state of a claim, including a finished one.
func (c *Controller) GetClaim(ctx context.Context, claimNumber string) (*ClaimState, error) {
	var s ClaimState
	var role, by, comment string
	reads := []dex.AttributeRead{
		dex.ReadAttribute(expenseclaim.ClaimNumber, &s.ClaimNumber),
		dex.ReadAttribute(expenseclaim.Employee, &s.Employee),
		dex.ReadAttribute(expenseclaim.Manager, &s.Manager),
		dex.ReadAttribute(expenseclaim.AmountCents, &s.AmountCents),
		dex.ReadAttribute(expenseclaim.Description, &s.Description),
		dex.ReadAttribute(expenseclaim.ClaimStatus, &s.Status),
		dex.ReadAttribute(expenseclaim.PendingDecider, &s.PendingDecider),
		dex.ReadAttribute(expenseclaim.DecisionRole, &role),
		dex.ReadAttribute(expenseclaim.DecisionBy, &by),
		dex.ReadAttribute(expenseclaim.DecisionComment, &comment),
		dex.ReadAttribute(expenseclaim.PaymentNumber, &s.PaymentNumber),
	}
	if _, err := c.client.GetAttributes(ctx, expenseclaim.FlowID(claimNumber), reads...); err != nil {
		var notFound *dex.FlowNotFoundError
		if errors.As(err, &notFound) {
			return nil, ErrClaimNotFound
		}
		return nil, err
	}
	if s.Status == "" { // the first step has not committed yet
		s.Status = expenseclaim.StatusSubmitted
		s.ClaimNumber = claimNumber
	}
	if role != "" {
		s.Decision = &Decision{Role: role, By: by, Comment: comment}
	}
	return &s, nil
}
