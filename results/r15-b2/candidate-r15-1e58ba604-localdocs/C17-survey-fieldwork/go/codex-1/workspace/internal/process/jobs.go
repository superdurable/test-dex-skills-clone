package process

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"surveys/internal/panel"
)

type Jobs struct {
	Client    *dex.Client
	study     *StudyFlow
	fieldwork *FieldworkFlow
}

func NewJobs(panels *panel.Client) *Jobs {
	jobs := &Jobs{fieldwork: &FieldworkFlow{panels: panels}}
	jobs.study = &StudyFlow{jobs: jobs}
	return jobs
}

func (jobs *Jobs) Flows() []dex.Flow {
	return []dex.Flow{jobs.study, jobs.fieldwork}
}

type Admission struct {
	FlowID string `json:"flow_id"`
}

type StudyState struct {
	StudyInput
	Admission
	RunID     string            `json:"run_id"`
	Status    string            `json:"status"`
	Fieldwork map[string]string `json:"fieldwork_by_panel"`
	Report    *Report           `json:"report,omitempty"`
}

type FieldworkState struct {
	FieldworkAttempt
	Admission
	RunID    string    `json:"run_id"`
	Deadline time.Time `json:"deadline"`
	FieldworkOutcome
}

func (jobs *Jobs) StartStudy(ctx context.Context, input StudyInput) (Admission, error) {
	if err := validateStudy(input); err != nil {
		return Admission{}, err
	}
	initial, err := dex.InitialAttribute(studyInput, input)
	if err != nil {
		return Admission{}, err
	}
	id := studyID(input.Number)
	options := oneRunOptions(digest(input), initial)
	if _, err := jobs.Client.StartFlow(ctx, jobs.study, id, nil, options); err != nil {
		var already *dex.FlowAlreadyStartedError
		if errors.As(err, &already) {
			return Admission{}, fmt.Errorf("%w: study number is already in use", ErrConflict)
		}
		return Admission{}, err
	}
	return Admission{FlowID: id}, nil
}

func (jobs *Jobs) Study(ctx context.Context, number string) (StudyState, error) {
	id := studyID(number)
	info, err := jobs.Client.DescribeFlow(ctx, id)
	if err != nil {
		return StudyState{}, err
	}
	var input StudyInput
	var report Report
	var cutoff bool
	values, err := jobs.Client.GetAttributes(ctx, id, dex.ReadAttribute(studyInput, &input),
		dex.ReadAttribute(studyReport, &report), dex.ReadAttribute(studyCutoff, &cutoff))
	if err != nil {
		return StudyState{}, err
	}
	state := StudyState{
		StudyInput: input, Admission: Admission{FlowID: id}, RunID: info.RunID,
		Status: info.Status.String(), Fieldwork: make(map[string]string, len(input.Panels)),
	}
	for _, id := range input.Panels {
		state.Fieldwork[id] = studyFieldworkNumber(number, id)
	}
	if values.IsSet(studyReport) {
		state.Report = &report
		state.Status = "completed"
	} else if info.Status == dex.FlowRunning && cutoff {
		state.Status = "stopping"
	}
	return state, nil
}

func (jobs *Jobs) Report(ctx context.Context, number string) (*Report, error) {
	state, err := jobs.Study(ctx, number)
	if err != nil {
		return nil, err
	}
	if state.Report != nil {
		return state.Report, nil
	}
	if state.Status != "running" && state.Status != "stopping" {
		return nil, fmt.Errorf("%w: study closed with status %s without a report", ErrConflict, state.Status)
	}
	return nil, ErrPending
}

func (jobs *Jobs) StartFieldwork(ctx context.Context, input FieldworkInput) (Admission, error) {
	if err := ValidateFieldworkNumber(input.Number); err != nil {
		return Admission{}, err
	}
	if !validText(input.PanelID, 128) || !validText(input.Questionnaire, 16<<10) {
		return Admission{}, fmt.Errorf("%w: panel_id and questionnaire are required", ErrInvalid)
	}
	id, err := jobs.startAttempt(ctx, FieldworkAttempt{FieldworkInput: input, Attempt: 1})
	return Admission{FlowID: id}, err
}

func oneRunOptions(requestID string, identity dex.InitialAttributeDef) dex.StartFlowOptions {
	return dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{identity},
		IDReusePolicy:  dex.IDReuseDisallow,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	}
}

func (jobs *Jobs) startAttempt(ctx context.Context, attempt FieldworkAttempt) (string, error) {
	id := fieldworkID(attempt.Number, attempt.Attempt)
	initial, err := dex.InitialAttribute(attemptIdentity, attempt)
	if err != nil {
		return "", err
	}
	options := oneRunOptions(digest(attempt), initial)
	limit := fieldworkLimit
	options.Timeout = &limit
	options.TimeoutPolicy = dex.TimeoutHandler
	options.TimeoutHandlerOptions = &dex.FlowTimeoutHandlerOptions{
		LockAttributes: []dex.AttributeLock{dex.LockAttribute(stopReason)},
	}
	_, err = jobs.Client.StartFlow(ctx, jobs.fieldwork, id, nil, options)
	if err == nil {
		return id, nil
	}
	var already *dex.FlowAlreadyStartedError
	if !errors.As(err, &already) {
		return "", err
	}
	current, err := jobs.readAttempt(ctx, id)
	if err != nil {
		return "", err
	}
	if current == attempt {
		return id, nil
	}
	return "", fmt.Errorf("%w: fieldwork number or attempt already has a different request", ErrConflict)
}

func (jobs *Jobs) readAttempt(ctx context.Context, id string) (FieldworkAttempt, error) {
	var attempt FieldworkAttempt
	_, err := jobs.Client.GetAttributes(ctx, id, dex.ReadAttribute(attemptIdentity, &attempt))
	return attempt, err
}

// Attempts are contiguous and immutable. A retry key can be replayed even after a later retry.
func (jobs *Jobs) findAttempt(ctx context.Context, number, requestID string) (FieldworkAttempt, error) {
	var latest FieldworkAttempt
	for n := 1; ; n++ {
		attempt, err := jobs.readAttempt(ctx, fieldworkID(number, n))
		if err != nil {
			var missing *dex.FlowNotFoundError
			if n > 1 && errors.As(err, &missing) {
				return latest, nil
			}
			return FieldworkAttempt{}, err
		}
		if requestID != "" && attempt.RequestID == requestID {
			return attempt, nil
		}
		latest = attempt
	}
}

func (jobs *Jobs) RetryFieldwork(ctx context.Context, number, requestID string) (Admission, error) {
	if err := ValidateFieldworkNumber(number); err != nil {
		return Admission{}, err
	}
	if !validText(requestID, 128) {
		return Admission{}, fmt.Errorf("%w: retry requires a request_id", ErrInvalid)
	}
	latest, err := jobs.findAttempt(ctx, number, requestID)
	if err != nil {
		return Admission{}, err
	}
	id := fieldworkID(number, latest.Attempt)
	if latest.RequestID == requestID {
		return Admission{FlowID: id}, nil
	}
	_, ended, err := jobs.terminalOutcome(ctx, id)
	if err != nil {
		return Admission{}, err
	}
	if !ended {
		return Admission{}, fmt.Errorf("%w: fieldwork is still active", ErrConflict)
	}
	latest.Attempt++
	latest.RequestID = requestID
	id, err = jobs.startAttempt(ctx, latest)
	return Admission{FlowID: id}, err
}

func (jobs *Jobs) Fieldwork(ctx context.Context, number string, attempt int) (FieldworkState, error) {
	if err := ValidateFieldworkNumber(number); err != nil {
		return FieldworkState{}, err
	}
	if attempt == 0 {
		latest, err := jobs.findAttempt(ctx, number, "")
		if err != nil {
			return FieldworkState{}, err
		}
		attempt = latest.Attempt
	}
	id := fieldworkID(number, attempt)
	info, err := jobs.Client.DescribeFlow(ctx, id)
	if err != nil {
		return FieldworkState{}, err
	}
	var identity FieldworkAttempt
	var outcome FieldworkOutcome
	var started bool
	var stopping string
	_, err = jobs.Client.GetAttributes(ctx, id, dex.ReadAttribute(attemptIdentity, &identity),
		dex.ReadAttribute(attemptOutcome, &outcome), dex.ReadAttribute(panelStarted, &started),
		dex.ReadAttribute(stopReason, &stopping))
	if err != nil {
		return FieldworkState{}, err
	}
	if outcome.Status == "" {
		switch {
		case info.Status != dex.FlowRunning:
			outcome = missingOutcome(info)
		case stopping != "":
			outcome = FieldworkOutcome{Result: panel.Result{Status: "stopping"}, Reason: stopping}
		case started:
			outcome.Status = panel.Running
		default:
			outcome.Status = "starting"
		}
	}
	return FieldworkState{
		FieldworkAttempt: identity, Admission: Admission{FlowID: id}, RunID: info.RunID,
		Deadline: info.StartedAt.Add(fieldworkLimit), FieldworkOutcome: outcome,
	}, nil
}

func (jobs *Jobs) terminalOutcome(ctx context.Context, id string) (FieldworkOutcome, bool, error) {
	info, err := jobs.Client.DescribeFlow(ctx, id)
	if err != nil || info.Status == dex.FlowRunning {
		return FieldworkOutcome{}, false, err
	}
	var outcome FieldworkOutcome
	_, err = jobs.Client.GetAttributes(ctx, id, dex.ReadAttribute(attemptOutcome, &outcome))
	if err == nil && outcome.Status == "" {
		outcome = missingOutcome(info)
	}
	return outcome, err == nil, err
}

func missingOutcome(info dex.FlowInfo) FieldworkOutcome {
	return FieldworkOutcome{
		Result: panel.Result{Status: panel.Failed},
		Reason: "no_provider_outcome_" + info.Status.String(),
	}
}

func (jobs *Jobs) StopFieldwork(ctx context.Context, number string, attempt int) (Admission, error) {
	if err := ValidateFieldworkNumber(number); err != nil {
		return Admission{}, err
	}
	if attempt == 0 {
		latest, err := jobs.findAttempt(ctx, number, "")
		if err != nil {
			return Admission{}, err
		}
		attempt = latest.Attempt
	}
	id := fieldworkID(number, attempt)
	return Admission{FlowID: id}, jobs.requestStop(ctx, id, "operator", "operator-stop")
}

func (jobs *Jobs) requestStop(ctx context.Context, id, reason, requestID string) error {
	err := jobs.Client.InvokeRPCWithOptions(ctx, id, jobs.fieldwork.RequestStop, reason, nil,
		dex.RPCInvokeOptions{RequestID: &requestID})
	var inactive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if !errors.As(err, &inactive) && !errors.As(err, &closing) {
		return err
	}
	info, readErr := jobs.Client.DescribeFlow(ctx, id)
	if readErr != nil {
		return readErr
	}
	if info.Status != dex.FlowRunning {
		return nil
	}
	return err
}
