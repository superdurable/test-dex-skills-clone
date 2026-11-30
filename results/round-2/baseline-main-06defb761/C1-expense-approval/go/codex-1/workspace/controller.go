package expenseclaims

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Controller struct {
	Client *dex.Client
	Flow   *ExpenseClaimFlow
}

func flowID(number string) string { return "expense-" + number }
func (c Controller) Start(ctx context.Context, claim Claim) (string, error) {
	if strings.TrimSpace(claim.Number) == "" || strings.TrimSpace(claim.Employee) == "" || strings.TrimSpace(claim.Manager) == "" || strings.TrimSpace(claim.FinanceDirector) == "" || claim.AmountCents <= 0 || strings.TrimSpace(claim.Description) == "" {
		return "", errors.New("all claim fields are required and amount must be positive")
	}
	b, err := json.Marshal(claim)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	requestID := "start-" + hex.EncodeToString(sum[:])
	id := flowID(claim.Number)
	_, err = c.Client.StartFlow(ctx, c.Flow, id, claim, dex.StartFlowOptions{RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
	if err != nil {
		return "", err
	}
	return id, nil
}

// Decide requires a unique request ID for each logical action, reused on retries.
func (c Controller) Decide(ctx context.Context, number, requestID string, d Decision) (DecisionResult, error) {
	if requestID == "" {
		return DecisionResult{}, errors.New("request ID is required")
	}
	var result DecisionResult
	for {
		err := c.Client.InvokeRPCWithOptions(ctx, flowID(number), c.Flow.SubmitDecision, d, &result, dex.RPCInvokeOptions{RequestID: &requestID})
		if err == nil {
			return result, nil
		}
		var conflict *dex.RPCLockConflictError
		if errors.As(err, &conflict) {
			select {
			case <-ctx.Done():
				return result, ctx.Err()
			case <-time.After(50 * time.Millisecond):
				continue
			}
		}
		var closed *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if errors.As(err, &closed) || errors.As(err, &closing) {
			return DecisionResult{Reason: "decision not accepted: claim is no longer awaiting a decision"}, nil
		}
		return result, fmt.Errorf("decision outcome may be unknown; retry with the same request ID: %w", err)
	}
}
func (c Controller) Read(ctx context.Context, number string) (State, error) {
	var state State
	result, err := c.Client.GetAttributes(ctx, flowID(number), dex.ReadAttribute(ClaimState, &state))
	if err == nil && !result.IsSet(ClaimState) {
		return state, errors.New("claim is being initialized; retry the read")
	}
	return state, err
}
