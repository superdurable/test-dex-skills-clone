package claims

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const callTimeout = 15 * time.Second

// Controller is the minimal boundary that starts claims, triggers every user
// action, and reads state. Authentication and permission checks belong to the
// caller's trusted layer in front of it; the Flow additionally checks that the
// manager's decision comes from the claim's manager.
type Controller struct {
	app *Application
}

func NewController(app *Application) *Controller { return &Controller{app: app} }

// ClaimState is what employees, managers and the finance director see.
type ClaimState struct {
	ClaimNumber string `json:"claimNumber"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
	Status      string `json:"status"`
	// WaitingFor is "manager", "finance-director", or empty when nobody has to decide.
	WaitingFor      string `json:"waitingFor,omitempty"`
	DecisionRole    string `json:"decisionRole,omitempty"`
	DecisionBy      string `json:"decisionBy,omitempty"`
	DecisionComment string `json:"decisionComment,omitempty"`
	PaymentNumber   string `json:"paymentNumber,omitempty"`
	PaymentIssue    string `json:"paymentIssue,omitempty"`
}

var ErrClaimNotFound = errors.New("expense claim not found")

// SubmitClaim starts the claim's process. Submitting the same claim number again is a no-op.
func (c *Controller) SubmitClaim(ctx context.Context, claim ClaimInput) error {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	requestID := "submit-" + claim.ClaimNumber
	_, err := c.app.Client.StartFlow(ctx, c.app.Flow, FlowID(claim.ClaimNumber), claim, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return err
}

// ManagerDecide submits the manager's decision. The receipt says whether it counted.
func (c *Controller) ManagerDecide(ctx context.Context, claimNumber string, input DecisionInput) (DecisionReceipt, error) {
	return c.decide(ctx, claimNumber, func(ctx context.Context, receipt *DecisionReceipt) error {
		return c.app.Client.InvokeRPC(ctx, FlowID(claimNumber), c.app.Flow.DecideAsManager, input, receipt)
	})
}

// FinanceDirectorDecide submits the finance director's decision.
func (c *Controller) FinanceDirectorDecide(ctx context.Context, claimNumber string, input DecisionInput) (DecisionReceipt, error) {
	return c.decide(ctx, claimNumber, func(ctx context.Context, receipt *DecisionReceipt) error {
		return c.app.Client.InvokeRPC(ctx, FlowID(claimNumber), c.app.Flow.DecideAsFinanceDirector, input, receipt)
	})
}

func (c *Controller) decide(
	ctx context.Context, claimNumber string, invoke func(context.Context, *DecisionReceipt) error,
) (DecisionReceipt, error) {
	// A simultaneous decision holds the admission lock for a moment; retry until the lock is free.
	for attempt := 0; attempt < 20; attempt++ {
		callCtx, cancel := context.WithTimeout(ctx, callTimeout)
		var receipt DecisionReceipt
		err := invoke(callCtx, &receipt)
		cancel()
		var conflict *dex.RPCLockConflictError
		var notActive *dex.FlowNotActiveOrNotFoundError
		var notFound *dex.FlowNotFoundError
		switch {
		case err == nil:
			return receipt, nil
		case errors.As(err, &conflict):
			select {
			case <-time.After(100 * time.Millisecond):
			case <-ctx.Done():
				return DecisionReceipt{}, ctx.Err()
			}
		case errors.As(err, &notFound):
			return DecisionReceipt{}, ErrClaimNotFound
		case errors.As(err, &notActive):
			// The claim's process has ended, so no decision can count any more.
			return DecisionReceipt{Reason: ReasonAlreadyDecided}, nil
		default:
			return DecisionReceipt{}, err
		}
	}
	return DecisionReceipt{}, errors.New("decision could not be admitted: claim is busy")
}

// RetryPayment lets finance retry a payment after payroll stayed down. It reports whether a retry was queued.
func (c *Controller) RetryPayment(ctx context.Context, claimNumber, requestedBy string) (bool, error) {
	for attempt := 0; attempt < 20; attempt++ {
		callCtx, cancel := context.WithTimeout(ctx, callTimeout)
		var queued bool
		err := c.app.Client.InvokeRPC(callCtx, FlowID(claimNumber), c.app.Flow.RetryPayment, requestedBy, &queued)
		cancel()
		var conflict *dex.RPCLockConflictError
		var notActive *dex.FlowNotActiveOrNotFoundError
		switch {
		case err == nil:
			return queued, nil
		case errors.As(err, &conflict):
			time.Sleep(100 * time.Millisecond)
		case errors.As(err, &notActive):
			return false, nil
		default:
			return false, err
		}
	}
	return false, errors.New("retry could not be queued: claim is busy")
}

// GetClaim reads the committed state of a claim, open or closed.
func (c *Controller) GetClaim(ctx context.Context, claimNumber string) (ClaimState, error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	var s ClaimState
	var pending string
	_, err := c.app.Client.GetAttributes(ctx, FlowID(claimNumber),
		dex.ReadAttribute(ClaimNumber, &s.ClaimNumber), dex.ReadAttribute(Employee, &s.Employee),
		dex.ReadAttribute(Manager, &s.Manager), dex.ReadAttribute(AmountCents, &s.AmountCents),
		dex.ReadAttribute(Description, &s.Description), dex.ReadAttribute(Status, &s.Status),
		dex.ReadAttribute(PendingDecider, &pending), dex.ReadAttribute(DecisionRole, &s.DecisionRole),
		dex.ReadAttribute(DecisionBy, &s.DecisionBy), dex.ReadAttribute(DecisionComment, &s.DecisionComment),
		dex.ReadAttribute(PaymentNumber, &s.PaymentNumber), dex.ReadAttribute(PaymentIssue, &s.PaymentIssue),
	)
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		return ClaimState{}, ErrClaimNotFound
	}
	if err != nil {
		return ClaimState{}, err
	}
	if pending == RoleManager || pending == RoleFinanceDirector {
		s.WaitingFor = pending
	}
	return s, nil
}
