// Package controller is the application boundary for expense claims. It starts
// the claim process, triggers every user action, and reads claim state. It has
// no state of its own: Dex owns every fact.
package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
)

var (
	// ErrClaimConflict: the claim number is already used by a different claim.
	ErrClaimConflict = errors.New("a different claim already uses this claim number")
	// ErrClaimNotFound: no claim has this number.
	ErrClaimNotFound = errors.New("claim not found")
	// ErrInvalidClaim: the submission is missing required data.
	ErrInvalidClaim = errors.New("invalid claim")
	// ErrDecisionBusy: the decision could not be tried because another decision
	// was being recorded at the same time. It was not accepted; ask again.
	ErrDecisionBusy = errors.New("decision not accepted: another decision is being recorded, try again")
)

// Controller exposes the claim operations.
type Controller struct {
	client            *dex.Client
	flow              *claims.ExpenseClaimFlow
	financeDirectorID string
}

// ClaimView is the current state of a claim.
type ClaimView struct {
	ClaimNumber string `json:"claimNumber"`
	EmployeeID  string `json:"employeeId"`
	ManagerID   string `json:"managerId"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
	// Status is PENDING_MANAGER, PENDING_FINANCE_DIRECTOR, APPROVED, REJECTED
	// or PAID.
	Status string `json:"status"`
	// WaitingForRole and WaitingForActor say who has to decide the claim now.
	// Both are empty once it is decided.
	WaitingForRole  string `json:"waitingForRole,omitempty"`
	WaitingForActor string `json:"waitingForActor,omitempty"`
	// DecidedByRole is MANAGER, FINANCE_DIRECTOR or AUTOMATIC.
	DecidedByRole   string `json:"decidedByRole,omitempty"`
	DecidedByActor  string `json:"decidedByActor,omitempty"`
	DecisionComment string `json:"decisionComment,omitempty"`
	// PaymentNumber is the payroll payment number, set once Status is PAID.
	PaymentNumber string `json:"paymentNumber,omitempty"`
	// PaymentIssue is set when payroll could not be reached within the retry budget.
	PaymentIssue string `json:"paymentIssue,omitempty"`
}

func New(client *dex.Client, flow *claims.ExpenseClaimFlow, financeDirectorID string) *Controller {
	return &Controller{client: client, flow: flow, financeDirectorID: financeDirectorID}
}

// SubmitClaim starts the claim process. Submitting the identical claim again
// is safe and returns the same claim; a different claim with the same number
// returns ErrClaimConflict. It returns once the claim is recorded.
func (c *Controller) SubmitClaim(ctx context.Context, claim claims.Claim) error {
	if claim.ClaimNumber == "" || claim.EmployeeID == "" || claim.ManagerID == "" ||
		claim.AmountCents <= 0 || strings.Contains(claim.ClaimNumber, "/") {
		return ErrInvalidClaim
	}
	payload, err := json.Marshal(claim)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(payload)
	requestID := "submit-" + claim.ClaimNumber + "-" + hex.EncodeToString(digest[:8])
	flowID := claims.FlowID(claim.ClaimNumber)
	_, err = c.client.StartFlow(ctx, c.flow, flowID, claim, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		return ErrClaimConflict
	}
	if err != nil {
		return err
	}
	return c.client.WaitForStepCompletion(ctx, flowID,
		dex.StepExecutionID{StepType: claims.RecordClaimStepType}, dex.WaitForStepCompletionOptions{})
}

// DecideAsManager records the manager's decision (claims.DecisionApprove or
// claims.DecisionReject). The result says whether it counted.
func (c *Controller) DecideAsManager(ctx context.Context, claimNumber, managerID, decision string, comment *string) (claims.DecisionResult, error) {
	return c.decide(ctx, claimNumber, c.flow.DecideAsManager, managerID, decision, comment)
}

// DecideAsFinanceDirector records the finance director's decision.
func (c *Controller) DecideAsFinanceDirector(ctx context.Context, claimNumber, directorID, decision string, comment *string) (claims.DecisionResult, error) {
	return c.decide(ctx, claimNumber, c.flow.DecideAsFinanceDirector, directorID, decision, comment)
}

func (c *Controller) decide(
	ctx context.Context, claimNumber string,
	rpc func(dex.Context, claims.DecisionInput) (*dex.RPCResult[claims.DecisionResult], error),
	actorID, decision string, comment *string,
) (claims.DecisionResult, error) {
	input := claims.DecisionInput{ActorID: actorID, Decision: decision, Comment: comment}
	// A lock conflict means the decision was not tried at all, so retrying is
	// safe. The decision itself is only ever accepted once, under the lock.
	for attempt := 0; attempt < 10; attempt++ {
		var result claims.DecisionResult
		err := c.client.InvokeRPC(ctx, claims.FlowID(claimNumber), rpc, input, &result)
		var conflict *dex.RPCLockConflictError
		var notFound *dex.FlowNotFoundError
		var notActive *dex.FlowNotActiveOrNotFoundError
		switch {
		case err == nil:
			return result, nil
		case errors.As(err, &conflict):
			select {
			case <-time.After(time.Duration(attempt+1) * 50 * time.Millisecond):
			case <-ctx.Done():
				return claims.DecisionResult{}, ctx.Err()
			}
		case errors.As(err, &notFound):
			return claims.DecisionResult{}, ErrClaimNotFound
		case errors.As(err, &notActive):
			// The process is closed: the claim was already decided.
			view, readErr := c.GetClaim(ctx, claimNumber)
			if readErr != nil {
				return claims.DecisionResult{}, readErr
			}
			return claims.DecisionResult{
				Reason: "not accepted: the claim is already " + view.Status,
				Status: view.Status,
			}, nil
		default:
			return claims.DecisionResult{}, err
		}
	}
	return claims.DecisionResult{}, ErrDecisionBusy
}

// GetClaim returns the current state of a claim, open or closed.
func (c *Controller) GetClaim(ctx context.Context, claimNumber string) (ClaimView, error) {
	var view ClaimView
	_, err := c.client.GetAttributes(ctx, claims.FlowID(claimNumber),
		dex.ReadAttribute(claims.ClaimNumber, &view.ClaimNumber),
		dex.ReadAttribute(claims.EmployeeID, &view.EmployeeID),
		dex.ReadAttribute(claims.ManagerID, &view.ManagerID),
		dex.ReadAttribute(claims.AmountCents, &view.AmountCents),
		dex.ReadAttribute(claims.Description, &view.Description),
		dex.ReadAttribute(claims.Status, &view.Status),
		dex.ReadAttribute(claims.DecidedByRole, &view.DecidedByRole),
		dex.ReadAttribute(claims.DecidedByActor, &view.DecidedByActor),
		dex.ReadAttribute(claims.DecisionComment, &view.DecisionComment),
		dex.ReadAttribute(claims.PaymentNumber, &view.PaymentNumber),
		dex.ReadAttribute(claims.PaymentIssue, &view.PaymentIssue),
	)
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		return ClaimView{}, ErrClaimNotFound
	}
	if err != nil {
		return ClaimView{}, err
	}
	switch view.Status {
	case claims.StatusPendingManager:
		view.WaitingForRole, view.WaitingForActor = claims.RoleManager, view.ManagerID
	case claims.StatusPendingFinanceDirector:
		view.WaitingForRole, view.WaitingForActor = claims.RoleFinanceDirector, c.financeDirectorID
	}
	return view, nil
}

// ---- Application bootstrap ---------------------------------------------------

// Application owns the Worker and Client of one process.
type Application struct {
	Controller   *Controller
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

// Config configures StartApplication.
type Config struct {
	DexServerAddress  string
	CacheDir          string
	Payroll           claims.PayrollService
	FinanceDirectorID string
	ManagerDeadline   time.Duration // zero means 3 days
}

// StartApplication starts the Worker and builds the controller.
func StartApplication(cfg Config) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cfg.CacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := claims.NewExpenseClaimFlow(cfg.Payroll, cfg.FinanceDirectorID, cfg.ManagerDeadline)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: cfg.DexServerAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: cfg.DexServerAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	app := &Application{
		Controller: New(client, flow, cfg.FinanceDirectorID),
		cache:      cache, worker: worker, client: client, workerResult: make(chan error, 1),
	}
	go func() { app.workerResult <- worker.Start() }()
	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return nil, errors.Join(fmt.Errorf("worker registration: %w", err), app.Stop(context.Background()))
	}
	return app, nil
}

// Stop drains the Worker, then closes the Client and cache.
func (a *Application) Stop(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.client.Close(), a.cache.Close())
}
