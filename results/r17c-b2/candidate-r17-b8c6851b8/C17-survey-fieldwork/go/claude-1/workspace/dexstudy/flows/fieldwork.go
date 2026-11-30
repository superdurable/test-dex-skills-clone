package flows

import (
	"context"
	"errors"
	"time"

	"dexstudy/panel"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// FieldworkMaxDuration is how long any fieldwork may run before it ends on its own.
	FieldworkMaxDuration = 30 * 24 * time.Hour
	fieldworkPollEvery   = 10 * time.Second
)

// Fieldwork outcome statuses.
const (
	OutcomeCompleted = "completed"
	OutcomeFailed    = "failed"
	OutcomeStopped   = "stopped"
	OutcomeTimedOut  = "timed_out"
)

type FieldworkRequest struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	PanelID         string `json:"panelId"`
	Questionnaire   string `json:"questionnaire"`
	// ReportTo is the Flow ID of a study to notify when the fieldwork ends. Empty for direct starts.
	ReportTo string `json:"reportTo,omitempty"`
}

type FieldworkOutcome struct {
	Status        string `json:"status"`
	ResponseCount int    `json:"responseCount"`
}

type StopRequest struct {
	Reason string `json:"reason,omitempty"`
}

var (
	FieldworkRequestAttr = dex.DefineAttribute[FieldworkRequest]("fieldwork-request")
	FieldworkOutcomeAttr = dex.DefineAttribute[FieldworkOutcome]("fieldwork-outcome")
	StopRequests         = dex.DefineChannel[StopRequest]("fieldwork-stop-requests")
)

// FieldworkFlow is one fieldwork on one panel. Its Flow ID is the fieldwork number.
type FieldworkFlow struct {
	dex.FlowDefaults
	panel  *panel.Client
	client func() *dex.Client
	study  *StudyFlow
}

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startFieldwork{panel: f.panel}),
		dex.DefineStep(awaitFieldwork{panel: f.panel}),
		dex.DefineStep(reportOutcome{client: f.client, study: f.study}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{FieldworkRequestAttr, FieldworkOutcomeAttr},
		Channels:   []dex.ChannelDef{StopRequests},
	}
}

func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.StopFieldwork, nil)}
}

// StopFieldwork asks the fieldwork to stop. It only stores the request; the Flow stops the panel.
func (*FieldworkFlow) StopFieldwork(ctx dex.Context, req StopRequest) (*dex.RPCResult[dex.None], error) {
	if err := StopRequests.Publish(ctx, req); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// HandleTimeout runs after FieldworkMaxDuration: stop paying respondents and record the outcome.
func (f *FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	req, err := FieldworkRequestAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	st, err := f.panel.Stop(ctx, req.FieldworkNumber)
	if err != nil {
		return nil, err
	}
	if err := FieldworkOutcomeAttr.Set(ctx, timedOutOutcome(st)); err != nil {
		return nil, err
	}
	return dex.GoTo(reportOutcome{client: f.client, study: f.study}, nil), nil
}

func timedOutOutcome(st panel.Status) FieldworkOutcome {
	if o, ok := terminalOutcome(st); ok && o.Status != OutcomeStopped {
		return o // it had already ended on its own
	}
	return FieldworkOutcome{Status: OutcomeTimedOut}
}

func terminalOutcome(st panel.Status) (FieldworkOutcome, bool) {
	switch st.Status {
	case "completed":
		return FieldworkOutcome{Status: OutcomeCompleted, ResponseCount: st.ResponseCount}, true
	case "failed":
		return FieldworkOutcome{Status: OutcomeFailed}, true
	case "stopped":
		return FieldworkOutcome{Status: OutcomeStopped}, true
	}
	return FieldworkOutcome{}, false
}

// startFieldwork starts the panel fieldwork. The reference is stable across retries of this run
// and new for a later run of the same fieldwork number (a retry by the fieldwork team).
type startFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
	panel *panel.Client
}

func (s startFieldwork) Execute(ctx dex.Context, req FieldworkRequest) (*dex.StepDecision, error) {
	if err := FieldworkRequestAttr.Set(ctx, req); err != nil {
		return nil, err
	}
	reference := "start:" + ctx.FlowID() + ":" + ctx.RunID()
	if _, err := s.panel.Start(ctx, reference, req.FieldworkNumber, req.PanelID, req.Questionnaire); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFieldwork{panel: s.panel}, req), nil
}

// awaitFieldwork polls the panel on a durable Timer, and reacts at once to a stop request.
type awaitFieldwork struct {
	dex.StepDefaults
	panel *panel.Client
}

func remaining(ctx dex.Context) time.Duration {
	return FieldworkMaxDuration - time.Since(ctx.FlowStartedAt())
}

func (awaitFieldwork) WaitFor(ctx dex.Context, _ FieldworkRequest) (*dex.Wait, error) {
	d := fieldworkPollEvery
	if r := remaining(ctx); r < d {
		d = r
	}
	secs := time.Duration((d + time.Second - 1) / time.Second)
	if secs < 1 {
		secs = 1
	}
	return dex.AnyOf(StopRequests.ForOne(), dex.Timer(secs*time.Second)), nil
}

func (s awaitFieldwork) Execute(ctx dex.Context, req FieldworkRequest) (*dex.StepDecision, error) {
	var st panel.Status
	var err error
	stopMsgs, merr := StopRequests.GetConditionResults(ctx)
	if merr != nil {
		return nil, merr
	}
	switch {
	case len(stopMsgs) > 0:
		st, err = s.panel.Stop(ctx, req.FieldworkNumber)
	case remaining(ctx) <= 2*time.Second:
		st, err = s.panel.Stop(ctx, req.FieldworkNumber)
		if err == nil {
			if err := FieldworkOutcomeAttr.Set(ctx, timedOutOutcome(st)); err != nil {
				return nil, err
			}
			return dex.GoTo(reportOutcome{}, nil), nil
		}
	default:
		st, err = s.panel.Get(ctx, req.FieldworkNumber)
	}
	if err != nil {
		return nil, err
	}
	out, ended := terminalOutcome(st)
	if !ended {
		return dex.GoTo(awaitFieldwork{panel: s.panel}, req), nil
	}
	if err := FieldworkOutcomeAttr.Set(ctx, out); err != nil {
		return nil, err
	}
	return dex.GoTo(reportOutcome{}, nil), nil
}

// reportOutcome tells the owning study (if any) about the outcome; the study also reconciles on its own.
type reportOutcome struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	client func() *dex.Client
	study  *StudyFlow
}

func (r reportOutcome) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	req, err := FieldworkRequestAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	out, err := FieldworkOutcomeAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	if req.ReportTo != "" && r.client != nil {
		rid := "report:" + req.FieldworkNumber + ":" + ctx.RunID()
		err := r.client().InvokeRPCWithOptions(ctx, req.ReportTo, r.study.ReportFieldwork, FieldworkReport{
			FieldworkNumber: req.FieldworkNumber, RunID: ctx.RunID(), Outcome: out,
		}, nil, dex.RPCInvokeOptions{RequestID: &rid})
		var notActive *dex.FlowNotActiveOrNotFoundError
		var notFound *dex.FlowNotFoundError
		var closing *dex.FlowClosingError
		if err != nil && !errors.As(err, &notActive) && !errors.As(err, &notFound) && !errors.As(err, &closing) {
			return nil, err // the study is gone otherwise; it reconciles by itself
		}
	}
	return dex.GracefulComplete(out), nil
}

var _ = context.Background
