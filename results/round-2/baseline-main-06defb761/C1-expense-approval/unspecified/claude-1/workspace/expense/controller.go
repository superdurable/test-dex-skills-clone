package expense

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// ErrClaimNotFound is returned when no claim has the given number (or it was purged).
var ErrClaimNotFound = errors.New("claim not found")

// ClaimView is the current state of a claim, for employees, managers, and the finance director.
type ClaimView struct {
	ClaimNumber string `json:"claimNumber"`
	EmployeeID  string `json:"employeeId"`
	ManagerID   string `json:"managerId"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
	// Status is pending_manager, pending_finance_director, approved, rejected, or paid.
	Status string `json:"status"`
	// PendingDecider is manager or finance_director while a decision is outstanding, else empty.
	PendingDecider string `json:"pendingDecider"`
	DecisionRole   string `json:"decisionRole,omitempty"` // manager, finance_director, or automatic
	DecisionBy     string `json:"decisionBy,omitempty"`
	DecisionNote   string `json:"decisionComment,omitempty"`
	// PayrollPaymentNumber is set only once the claim is paid.
	PayrollPaymentNumber string `json:"payrollPaymentNumber,omitempty"`
}

// Controller is the minimal boundary of the process: start a claim, decide it, read it.
// The caller's identity (DeciderID) must already be authenticated by the surrounding
// application; the Flow checks it against the claim's manager / the finance director.
type Controller struct {
	flow   *ExpenseClaimFlow
	client *dex.Client
	worker *dex.Worker
	cache  *blobcache.Cache
	done   chan error
}

// Config configures StartController.
type Config struct {
	ServerAddress     string
	CacheDir          string
	Payroll           PayrollService
	FinanceDirectorID string
	ManagerTimeout    time.Duration // 72h in production
}

// StartController wires registry, client, and a pull Worker, and waits for registration.
func StartController(cfg Config) (*Controller, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cfg.CacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewExpenseClaimFlow(cfg.Payroll, cfg.FinanceDirectorID, cfg.ManagerTimeout)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: cfg.ServerAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: cfg.ServerAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	c := &Controller{flow: flow, client: client, worker: worker, cache: cache, done: make(chan error, 1)}
	go func() { c.done <- worker.Start() }()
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
	case runErr = <-c.done:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, c.client.Close(), c.cache.Close())
}

// SubmitClaim starts the claim process. Submitting the same claim number again with
// the same content is a no-op that succeeds; the claim number is the identity.
func (c *Controller) SubmitClaim(ctx context.Context, claim ClaimInput) error {
	requestID := "submit-" + claim.ClaimNumber
	_, err := c.client.StartFlow(ctx, c.flow, FlowIDFor(claim.ClaimNumber), claim, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	return err
}

// DecideAsManager records the manager's decision. The returned result says whether it counted.
func (c *Controller) DecideAsManager(ctx context.Context, claimNumber, managerID string, approve bool, comment *string) (DecisionResult, error) {
	return c.decide(ctx, claimNumber, DecisionInput{Role: RoleManager, DeciderID: managerID, Approve: approve, Comment: comment})
}

// DecideAsFinanceDirector records the finance director's decision.
func (c *Controller) DecideAsFinanceDirector(ctx context.Context, claimNumber, directorID string, approve bool, comment *string) (DecisionResult, error) {
	return c.decide(ctx, claimNumber, DecisionInput{Role: RoleFinanceDirector, DeciderID: directorID, Approve: approve, Comment: comment})
}

func (c *Controller) decide(ctx context.Context, claimNumber string, in DecisionInput) (DecisionResult, error) {
	for attempt := 0; ; attempt++ {
		var result DecisionResult
		err := c.client.InvokeRPC(ctx, FlowIDFor(claimNumber), c.flow.DecideClaim, in, &result)
		var conflict *dex.RPCLockConflictError
		var closed *dex.FlowNotActiveOrNotFoundError
		switch {
		case err == nil:
			return result, nil
		case errors.As(err, &conflict) && attempt < 20:
			// Another decision (or the deadline handover) holds the lock. Nothing was
			// applied; retry and the Flow will tell us whether ours still counts.
			select {
			case <-time.After(100 * time.Millisecond):
			case <-ctx.Done():
				return DecisionResult{}, ctx.Err()
			}
		case errors.As(err, &closed):
			// The claim is finished (rejected or paid) or does not exist.
			if view, readErr := c.GetClaim(ctx, claimNumber); readErr == nil {
				return DecisionResult{Reason: "claim already " + view.Status}, nil
			}
			return DecisionResult{}, ErrClaimNotFound
		default:
			return DecisionResult{}, err
		}
	}
}

// GetClaim reads the committed state. It needs no Worker and works after the claim closes.
func (c *Controller) GetClaim(ctx context.Context, claimNumber string) (ClaimView, error) {
	v := ClaimView{}
	reads := []dex.AttributeRead{
		dex.ReadAttribute(ClaimNumber, &v.ClaimNumber), dex.ReadAttribute(EmployeeID, &v.EmployeeID),
		dex.ReadAttribute(ManagerID, &v.ManagerID), dex.ReadAttribute(AmountCents, &v.AmountCents),
		dex.ReadAttribute(Description, &v.Description), dex.ReadAttribute(ClaimStatus, &v.Status),
		dex.ReadAttribute(PendingDecider, &v.PendingDecider), dex.ReadAttribute(DecisionRole, &v.DecisionRole),
		dex.ReadAttribute(DecisionBy, &v.DecisionBy), dex.ReadAttribute(DecisionComment, &v.DecisionNote),
		dex.ReadAttribute(PayrollPaymentNum, &v.PayrollPaymentNumber),
	}
	if _, err := c.client.GetAttributes(ctx, FlowIDFor(claimNumber), reads...); err != nil {
		var missing *dex.FlowNotActiveOrNotFoundError
		if errors.As(err, &missing) {
			return v, ErrClaimNotFound
		}
		return v, fmt.Errorf("read claim %s: %w", claimNumber, err)
	}
	if v.ClaimNumber == "" {
		v.Status = "submitting" // started but the first Step has not committed yet
		v.ClaimNumber = claimNumber
	}
	return v, nil
}
