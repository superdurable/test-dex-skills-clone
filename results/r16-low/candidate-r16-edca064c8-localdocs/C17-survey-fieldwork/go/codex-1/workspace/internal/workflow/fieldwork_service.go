package workflow

import (
	"context"
	"errors"
	"fmt"

	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

func (s *Services) StartFieldwork(ctx context.Context, request FieldworkRequest, reference string) (admission, error) {
	if err := request.validate(); err != nil {
		return admission{}, err
	}
	if err := validateIdentifier("reference", reference); err != nil {
		return admission{}, err
	}
	operation := stableID("operator-start", request.Number, reference)
	return s.startFieldwork(ctx, request, operation)
}

func (s *Services) startFieldwork(ctx context.Context, request FieldworkRequest, operation string) (admission, error) {
	id := numberID(request.Number)
	if _, err := s.Client.StartFlow(ctx, s.number, id, nil, startOptions(id)); err != nil {
		return admission{}, err
	}
	return s.reserve(ctx, reserveInput{Request: request, Operation: operation})
}

func (s *Services) RetryFieldwork(ctx context.Context, number, reference string) (admission, error) {
	if err := validateIdentifier("fieldwork_number", number); err != nil {
		return admission{}, err
	}
	if err := validateIdentifier("reference", reference); err != nil {
		return admission{}, err
	}
	return s.reserve(ctx, reserveInput{
		Request: FieldworkRequest{Number: number}, Operation: stableID("operator-retry", number, reference), Retry: true,
	})
}

func (s *Services) reserve(ctx context.Context, input reserveInput) (admission, error) {
	id := numberID(input.Request.Number)
	for range 8 {
		current, err := s.readReservation(ctx, input.Request.Number)
		if err != nil {
			return admission{}, err
		}
		input.ObservedID, input.Finished = current.Attempt.ID, false
		if input.ObservedID != "" {
			_, _, finished, err := s.attemptStatus(ctx, current.Attempt)
			if err != nil {
				return admission{}, err
			}
			input.Finished = finished
		}
		var result admission
		err = s.Client.InvokeRPCWithOptions(ctx, id, s.number.Reserve, input, &result,
			dex.RPCInvokeOptions{LoadAttributeMapInstances: []dex.AttributeMapLoad{operationReceipts.Load(input.Operation)}})
		var locked *dex.RPCLockConflictError
		if errors.As(err, &locked) || (err == nil && result.Status == "refresh") {
			continue
		}
		if err != nil {
			return admission{}, err
		}
		switch result.Status {
		case "reference_conflict":
			return admission{}, fmt.Errorf("%w: reference already used for different details", ErrConflict)
		case "missing":
			return admission{}, fmt.Errorf("%w: fieldwork %q", ErrNotFound, input.Request.Number)
		}
		return result, nil
	}
	return admission{}, ErrBusy
}

func (s *Services) readReservation(ctx context.Context, number string) (reservation, error) {
	var current reservation
	_, err := s.Client.GetAttributes(ctx, numberID(number), dex.ReadAttribute(currentReservation, &current))
	var missing *dex.FlowNotFoundError
	if errors.As(err, &missing) {
		return reservation{}, fmt.Errorf("%w: fieldwork %q", ErrNotFound, number)
	}
	return current, err
}

type FieldworkState struct {
	Attempt
	Request FieldworkRequest `json:"request"`
	RunID   string           `json:"run_id,omitempty"`
	Outcome
}

func (s *Services) ReadFieldwork(ctx context.Context, number string) (FieldworkState, error) {
	current, err := s.readReservation(ctx, number)
	if err != nil {
		return FieldworkState{}, err
	}
	if current.Attempt.ID == "" {
		return FieldworkState{}, fmt.Errorf("%w: fieldwork %q", ErrNotFound, number)
	}
	outcome, runID, _, err := s.attemptStatus(ctx, current.Attempt)
	if err == nil && outcome.Status == "running" {
		outcome = Outcome{Status: "starting"}
		_, err = s.Client.GetAttributes(ctx, current.Attempt.ID, dex.ReadAttribute(fieldworkOutcome, &outcome))
	}
	return FieldworkState{Attempt: current.Attempt, Request: current.Request, RunID: runID, Outcome: outcome}, err
}

func (s *Services) StopFieldwork(ctx context.Context, number, reference string) (Attempt, error) {
	if err := validateIdentifier("fieldwork_number", number); err != nil {
		return Attempt{}, err
	}
	if err := validateIdentifier("reference", reference); err != nil {
		return Attempt{}, err
	}
	var attempt Attempt
	operation := stableID("operator-stop", number, reference)
	err := s.Client.InvokeRPCWithOptions(ctx, numberID(number), s.number.StopLatest, operation, &attempt,
		dex.RPCInvokeOptions{RequestID: ptr.Any(operation), LoadAttributeMapInstances: []dex.AttributeMapLoad{operationReceipts.Load(operation)}})
	var locked *dex.RPCLockConflictError
	if errors.As(err, &locked) {
		return Attempt{}, ErrBusy
	}
	var missing *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &missing) || (err == nil && attempt.ID == "") {
		return Attempt{}, fmt.Errorf("%w: fieldwork %q", ErrNotFound, number)
	}
	return attempt, err
}

// An attempt ID belongs to one Dex run. The number Flow tracks whether it
// previously launched, so a pending launch can be distinguished from a purge.
func (s *Services) attemptStatus(ctx context.Context, attempt Attempt) (Outcome, string, bool, error) {
	info, err := s.Client.DescribeFlow(ctx, attempt.ID)
	var missing *dex.FlowNotFoundError
	if errors.As(err, &missing) {
		var launched bool
		_, err = s.Client.GetAttributes(ctx, numberID(attempt.Number),
			dex.ReadAttributeMapInstance(launchedAttempts, attempt.ID, &launched))
		if err != nil {
			return Outcome{}, "", false, err
		}
		if !launched {
			return Outcome{Status: "starting"}, "", false, nil
		}
		info, err = s.Client.DescribeFlow(ctx, attempt.ID)
		if errors.As(err, &missing) {
			return Outcome{Status: "failed", Reason: "attempt_unavailable"}, "", true, nil
		}
	}
	if err != nil {
		return Outcome{}, "", false, err
	}
	if info.Status == dex.FlowRunning {
		return Outcome{Status: "running"}, info.RunID, false, nil
	}
	var outcome Outcome
	if _, err := s.Client.GetAttributes(ctx, attempt.ID, dex.ReadAttribute(fieldworkOutcome, &outcome)); err != nil {
		if errors.As(err, &missing) {
			return Outcome{Status: "failed", Reason: "attempt_unavailable"}, info.RunID, true, nil
		}
		return Outcome{}, "", false, err
	}
	if outcome.Status == "" || outcome.Status == "running" {
		outcome = Outcome{Status: "failed", Reason: "dex_" + info.Status.String()}
	}
	return outcome, info.RunID, true, nil
}

func (s *Services) requestAttemptStop(ctx context.Context, attempt Attempt, reason string) error {
	err := s.Client.InvokeRPCWithOptions(ctx, attempt.ID, s.job.RequestStop, stopCommand{Reason: reason}, nil,
		dex.RPCInvokeOptions{RequestID: ptr.Any(stableID("attempt-stop", attempt.ID, reason))})
	if err == nil {
		return nil
	}
	var inactive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if errors.As(err, &closing) {
		return nil
	}
	if errors.As(err, &inactive) {
		_, _, ended, statusErr := s.attemptStatus(ctx, attempt)
		if statusErr != nil {
			return statusErr
		}
		if ended {
			return nil
		}
	}
	return err
}
