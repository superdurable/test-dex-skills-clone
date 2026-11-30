package claims

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	ErrClaimNotFound = errors.New("claim not found")
	ErrForbidden     = errors.New("actor cannot read this claim")
	ErrClaimExists   = errors.New("claim number already exists with different details")
)

type Service struct {
	client   *dex.Client
	flow     *ExpenseClaimFlow
	director string
}

func NewService(client *dex.Client, flow *ExpenseClaimFlow, director string) *Service {
	return &Service{client: client, flow: flow, director: director}
}

func (service *Service) Submit(ctx context.Context, claim Claim) (string, error) {
	if err := claim.Validate(); err != nil {
		return "", err
	}
	details, err := dex.InitialAttribute(claimDetails, claimRecord{Claim: claim, Director: service.director})
	if err != nil {
		return "", err
	}
	initial, err := dex.InitialAttribute(review, initialReview(claim, time.Now().UTC()))
	if err != nil {
		return "", err
	}

	// A claim number names one Flow. An identical submission replays its start.
	requestID, err := hashRequest("submit-", claim)
	if err != nil {
		return "", err
	}
	flowID := FlowID(claim.Number)
	_, err = service.client.StartFlow(ctx, service.flow, flowID, nil, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{details, initial},
		IDReusePolicy:  dex.IDReuseDisallow,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		return "", ErrClaimExists
	}
	if err != nil {
		return "", err
	}
	return flowID, nil
}

func (service *Service) Get(ctx context.Context, number, actor string) (State, error) {
	var claim claimRecord
	var current reviewRecord
	var payment string
	_, err := service.client.GetAttributes(ctx, FlowID(number),
		dex.ReadAttribute(claimDetails, &claim),
		dex.ReadAttribute(review, &current),
		dex.ReadAttribute(paymentNumber, &payment),
	)
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		return State{}, ErrClaimNotFound
	}
	if err != nil {
		return State{}, err
	}
	if !claim.canRead(actor) {
		return State{}, ErrForbidden
	}

	state := State{Claim: claim.Claim, Status: current.statusAt(time.Now()),
		Decision: current.Decision, ManagerDeadline: current.Deadline, PayrollPaymentNo: payment}
	switch {
	case payment != "":
		state.Status = Paid
	case state.Status == AwaitingManager:
		state.AwaitingRole = Manager
		state.AwaitingActor = claim.Manager
	case state.Status == AwaitingDirector:
		state.AwaitingRole = FinanceDirector
		state.AwaitingActor = claim.Director
	}
	return state, nil
}

func (service *Service) Decide(ctx context.Context, number, actor, key string, decision Decision) (DecisionResult, error) {
	input := decisionRequest{Actor: actor, Decision: decision}
	requestID, err := hashRequest("decide-", struct {
		Key   string          `json:"key"`
		Input decisionRequest `json:"input"`
	}{key, input})
	if err != nil {
		return DecisionResult{}, err
	}
	var result DecisionResult
	for delay := 10 * time.Millisecond; ; delay = min(2*delay, 250*time.Millisecond) {
		err = service.client.InvokeRPCWithOptions(ctx, FlowID(number), service.flow.DecideClaim,
			input, &result, dex.RPCInvokeOptions{RequestID: &requestID})
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			break
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return DecisionResult{}, ctx.Err()
		case <-timer.C:
		}
	}
	var closed *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	var missing *dex.FlowNotFoundError
	if errors.As(err, &closed) || errors.As(err, &closing) || errors.As(err, &missing) {
		if _, readErr := service.Get(ctx, number, actor); readErr != nil {
			return DecisionResult{}, readErr
		}
		return DecisionResult{Reason: "claim is no longer accepting decisions"}, nil
	}
	return result, err
}

func hashRequest(prefix string, input any) (string, error) {
	payload, err := json.Marshal(input)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(payload)
	return prefix + hex.EncodeToString(sum[:]), nil
}
