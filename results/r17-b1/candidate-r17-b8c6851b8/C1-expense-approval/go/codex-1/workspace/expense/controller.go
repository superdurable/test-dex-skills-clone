package expense

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var ErrForbidden = errors.New("actor is not allowed to access this claim")

type Controller struct {
	Client          *dex.Client
	Flow            *ExpenseClaimFlow
	FinanceDirector string
}

func (controller Controller) Submit(ctx context.Context, actor string, claim Claim) error {
	if err := claim.Validate(); err != nil {
		return err
	}
	if actor != claim.Employee {
		return ErrForbidden
	}

	review := newReview(claim, controller.FinanceDirector, time.Now().UTC())
	initial, err := dex.InitialAttribute(claimReview, review)
	if err != nil {
		return err
	}
	body, err := json.Marshal(claim)
	if err != nil {
		return err
	}
	requestID := fmt.Sprintf("submit-%x", sha256.Sum256(body))
	_, err = controller.Client.StartFlow(ctx, controller.Flow, FlowID(claim.Number), nil, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{initial},
		IDReusePolicy:  dex.IDReuseDisallow,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	return err
}

func (controller Controller) Get(ctx context.Context, actor, number string) (ClaimState, error) {
	var review Review
	var payment string
	_, err := controller.Client.GetAttributes(ctx, FlowID(number),
		dex.ReadAttribute(claimReview, &review), dex.ReadAttribute(payrollNumber, &payment))
	if err != nil {
		return ClaimState{}, err
	}
	if !review.canRead(actor) {
		return ClaimState{}, ErrForbidden
	}
	return review.view(time.Now().UTC(), payment), nil
}

func (controller Controller) Decide(ctx context.Context, actor, number, retryKey string, decision Decision) (DecisionResult, error) {
	if err := decision.Validate(); err != nil {
		return DecisionResult{}, err
	}
	input := decisionInput{Decision: decision, Actor: actor}
	var options dex.RPCInvokeOptions
	if retryKey != "" {
		body, err := json.Marshal(input)
		if err != nil {
			return DecisionResult{}, err
		}
		requestID := fmt.Sprintf("decision-%x", sha256.Sum256([]byte(retryKey+"\n"+string(body))))
		options.RequestID = &requestID
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	flowID := FlowID(number)
	for {
		var result DecisionResult
		err := controller.Client.InvokeRPCWithOptions(ctx, flowID, controller.Flow.SubmitDecision, input, &result, options)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			return result, err
		}

		// Older Dex servers return contention immediately, before the handler runs.
		select {
		case <-ctx.Done():
			return DecisionResult{}, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}
