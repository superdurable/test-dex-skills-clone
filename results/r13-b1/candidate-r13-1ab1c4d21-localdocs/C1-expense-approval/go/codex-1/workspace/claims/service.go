package claims

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Service struct {
	client   *dex.Client
	flow     *ExpenseClaimFlow
	director string
}

func NewService(client *dex.Client, flow *ExpenseClaimFlow, director string) *Service {
	return &Service{client: client, flow: flow, director: director}
}

func (s *Service) Submit(ctx context.Context, claim Claim) error {
	if err := claim.Validate(); err != nil {
		return err
	}
	requestID, err := requestHash("submit-", claim)
	if err != nil {
		return err
	}
	initial, err := dex.InitialAttribute(claimState, initialState(claim, s.director, time.Now()))
	if err != nil {
		return err
	}
	_, err = s.client.StartFlow(ctx, s.flow, FlowID(claim.Number), nil, dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseDisallow,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		Attributes:     []dex.InitialAttributeDef{initial},
	})
	return err
}

func (s *Service) Get(ctx context.Context, number string) (State, error) {
	var state State
	read, err := s.client.GetAttributes(ctx, FlowID(number), dex.ReadAttribute(claimState, &state))
	if err != nil {
		return State{}, err
	}
	if !read.IsSet(claimState) {
		return State{}, errors.New("expense claim state is missing")
	}
	return state.At(time.Now()), nil
}

func (s *Service) Decide(ctx context.Context, number string, request DecisionRequest, key string) (DecisionResult, error) {
	var options dex.RPCInvokeOptions
	if key != "" {
		id, err := requestHash("decision-", struct {
			Key string
			DecisionRequest
		}{key, request})
		if err != nil {
			return DecisionResult{}, err
		}
		options.RequestID = &id
	}

	for delay := 10 * time.Millisecond; ; delay = min(2*delay, 250*time.Millisecond) {
		var result DecisionResult
		err := s.client.InvokeRPCWithOptions(ctx, FlowID(number), s.flow.SubmitDecision, request, &result, options)
		if err == nil {
			return result, nil
		}
		var lockConflict *dex.RPCLockConflictError
		var inactive *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		switch {
		case errors.As(err, &lockConflict):
			timer := time.NewTimer(delay)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return DecisionResult{}, ctx.Err()
			}
		case errors.As(err, &inactive), errors.As(err, &closing):
			state, readErr := s.Get(ctx, number)
			if readErr != nil {
				return DecisionResult{}, readErr
			}
			if request.Actor != state.Assignee(request.Role) {
				return DecisionResult{Reason: "actor_not_assigned"}, nil
			}
			return DecisionResult{Reason: "claim_closed", Status: state.Status}, nil
		default:
			return DecisionResult{}, err
		}
	}
}

func requestHash(prefix string, value any) (string, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s%x", prefix, sha256.Sum256(body)), nil
}
