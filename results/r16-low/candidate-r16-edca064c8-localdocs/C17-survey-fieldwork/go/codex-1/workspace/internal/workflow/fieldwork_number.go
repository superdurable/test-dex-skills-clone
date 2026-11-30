package workflow

import (
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

type Attempt struct {
	Number string `json:"fieldwork_number"`
	ID     string `json:"attempt_id"`
}

type reservation struct {
	Request FieldworkRequest `json:"request"`
	Attempt Attempt          `json:"attempt"`
}

type reserveInput struct {
	Request    FieldworkRequest `json:"request"`
	Operation  string           `json:"operation"`
	ObservedID string           `json:"observed_id"`
	Finished   bool             `json:"finished"`
	Retry      bool             `json:"retry"`
}

type admission struct {
	Attempt Attempt `json:"attempt"`
	Status  string  `json:"status"`
}

type receipt struct {
	Admission   admission `json:"admission"`
	Fingerprint string    `json:"fingerprint"`
}

var (
	currentReservation = dex.DefineAttribute[reservation]("current_reservation")
	operationReceipts  = dex.DefineAttributeMap[receipt]("fieldwork_receipts")
	launchedAttempts   = dex.DefineAttributeMap[bool]("launched_attempts")
)

type FieldworkNumberFlow struct {
	dex.FlowDefaults
	services *Services
}

func (f *FieldworkNumberFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStep(launchFieldwork{services: f.services}),
		dex.DefineStep(deliverOperatorStop{services: f.services}),
	}
}

func (*FieldworkNumberFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{currentReservation, operationReceipts, launchedAttempts}}
}

func (f *FieldworkNumberFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.Reserve, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(currentReservation)}}),
		dex.DefineRPC(f.StopLatest, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(currentReservation)}}),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (*FieldworkNumberFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*FieldworkNumberFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*FieldworkNumberFlow) Reserve(ctx dex.Context, input reserveInput) (*dex.RPCResult[admission], error) {
	reply := &dex.RPCResult[admission]{}
	fingerprint := stableID(input.Request.Number, input.Request.PanelID, input.Request.Questionnaire)
	previous, err := operationReceipts.Get(ctx, input.Operation)
	var missing *dex.AttributeNotFoundError
	if err == nil {
		reply.Output = previous.Admission
		if !input.Retry && previous.Fingerprint != fingerprint {
			reply.Output = admission{Status: "reference_conflict"}
		}
		return reply, nil
	}
	if !errors.As(err, &missing) {
		return nil, err
	}

	current, err := readOptional(ctx, currentReservation)
	if err != nil {
		return nil, err
	}
	if current.Attempt.ID != input.ObservedID {
		reply.Output.Status = "refresh"
		return reply, nil
	}
	request := input.Request
	if input.Retry {
		if current.Attempt.ID == "" {
			reply.Output.Status = "missing"
			return reply, nil
		}
		request = current.Request
	}

	switch {
	case current.Attempt.ID == "" || input.Finished:
		attempt := Attempt{Number: request.Number, ID: "fieldwork-attempt-" + input.Operation}
		next := reservation{Request: request, Attempt: attempt}
		if err := currentReservation.Set(ctx, next); err != nil {
			return nil, err
		}
		reply.Output = admission{Attempt: attempt, Status: "accepted"}
		reply.NextSteps = []dex.StepMovement{dex.MovementOf(launchFieldwork{}, next)}
	case current.Request == request:
		reply.Output = admission{Attempt: current.Attempt, Status: "joined"}
	default:
		reply.Output = admission{Status: "different_request"}
	}
	if err := operationReceipts.Set(ctx, input.Operation, receipt{Admission: reply.Output, Fingerprint: fingerprint}); err != nil {
		return nil, err
	}
	return reply, nil
}

func (*FieldworkNumberFlow) StopLatest(ctx dex.Context, operation string) (*dex.RPCResult[Attempt], error) {
	old, err := operationReceipts.Get(ctx, operation)
	var missing *dex.AttributeNotFoundError
	if err == nil {
		return &dex.RPCResult[Attempt]{Output: old.Admission.Attempt}, nil
	}
	if !errors.As(err, &missing) {
		return nil, err
	}
	current, err := readOptional(ctx, currentReservation)
	if err != nil {
		return nil, err
	}
	attempt := current.Attempt
	reply := &dex.RPCResult[Attempt]{Output: attempt}
	if attempt.ID != "" {
		reply.NextSteps = []dex.StepMovement{dex.MovementOf(deliverOperatorStop{}, attempt)}
		if err := operationReceipts.Set(ctx, operation, receipt{Admission: admission{Attempt: attempt}}); err != nil {
			return nil, err
		}
	}
	return reply, nil
}

// dex:group group-id:launch group-label:"Launch fieldwork"
// dex:explanation text:"Start the reserved attempt with its unique Flow ID and 30-day deadline."
type launchFieldwork struct {
	dex.StepDefaultsNoWaitFor[reservation]
	services *Services
}

func (launchFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 20 * time.Second}
}

func (s launchFieldwork) Execute(ctx dex.Context, input reservation) (*dex.StepDecision, error) {
	options := startOptions(input.Attempt.ID)
	options.Timeout = ptr.Any(fieldworkLimit)
	options.TimeoutPolicy = dex.TimeoutHandler
	if _, err := s.services.Client.StartFlow(ctx, s.services.job, input.Attempt.ID, input.Request, options); err != nil {
		return nil, err
	}
	if err := launchedAttempts.Set(ctx, input.Attempt.ID, true); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:stop group-label:"Forward operator stop"
// dex:explanation text:"Deliver an operator's durable stop request to the exact attempt selected at acceptance."
type deliverOperatorStop struct {
	dex.StepDefaultsNoWaitFor[Attempt]
	services *Services
}

func (deliverOperatorStop) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 20 * time.Second}
}

func (s deliverOperatorStop) Execute(ctx dex.Context, attempt Attempt) (*dex.StepDecision, error) {
	if err := s.services.requestAttemptStop(ctx, attempt, "operator"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}
