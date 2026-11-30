package expenseclaims

import (
	"context"
	"errors"
	"os"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// ClaimState is what employees, managers, and the finance director see.
type ClaimState struct {
	Status        string
	PaymentNumber string
	Comment       string
}

// Controller submits claims, records decisions, and reads claim state.
type Controller struct {
	client *dex.Client
	flow   *ExpenseClaimFlow
}

func ClaimFlowID(claimNumber string) string {
	return "expense-claim-" + claimNumber
}

// NewController opens a Client for the Flow; close the returned cache after the Client.
func NewController(flow *ExpenseClaimFlow) (*Controller, *blobcache.Cache, error) {
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".dex-blob-cache/expense-claims", MaxBytes: 1 << 28})
	if err != nil {
		return nil, nil, err
	}
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, nil, errors.Join(err, cache.Close())
	}
	return &Controller{client: client, flow: flow}, cache, nil
}

// SubmitClaim starts one run per claim number; a repeated submit of the same claim starts nothing new.
func (controller *Controller) SubmitClaim(ctx context.Context, claim ExpenseClaim) (string, error) {
	flowID := ClaimFlowID(claim.ClaimNumber)
	_, err := controller.client.StartFlow(ctx, controller.flow, flowID, claim,
		dex.StartFlowOptions{IDReusePolicy: dex.IDReuseDisallow})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if err != nil && !errors.As(err, &alreadyStarted) {
		return "", err
	}
	return flowID, nil
}

// DecideClaim returns false when the decision was not accepted, for example because another one counted first.
func (controller *Controller) DecideClaim(ctx context.Context, claimNumber string, approve bool, request ClaimDecisionRequest) (bool, error) {
	rpc := controller.flow.RejectClaim
	if approve {
		rpc = controller.flow.ApproveClaim
	}
	err := controller.client.InvokeRPC(ctx, ClaimFlowID(claimNumber), rpc, request, nil)
	var lockConflict *dex.RPCLockConflictError
	var refused *dex.WorkerInvocationError
	switch {
	case err == nil:
		return true, nil
	case errors.As(err, &lockConflict):
		return false, nil
	case errors.As(err, &refused) && refused.Worker != nil &&
		(refused.Worker.Type == notAwaitingDeciderErrorTyp || refused.Worker.Type == "*errors.joinError"):
		return false, nil
	default:
		return false, err
	}
}

// ReadClaim reads the claim's committed status, payment number, and decision comment.
func (controller *Controller) ReadClaim(ctx context.Context, claimNumber string) (ClaimState, error) {
	var state ClaimState
	_, err := controller.client.GetAttributes(ctx, ClaimFlowID(claimNumber),
		dex.ReadAttribute(ClaimStatus, &state.Status),
		dex.ReadAttribute(PaymentNumber, &state.PaymentNumber),
		dex.ReadAttribute(DecisionComment, &state.Comment),
	)
	return state, err
}
