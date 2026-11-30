// Package sync holds the parking-takings sync agreement Flow.
//
// Model: one long-lived Flow per agreement (Flow ID = agreement ID).
//   - ScheduleExport (a loop) waits AnyOf(6h Timer, operator command). It only decides and
//     starts the export as a parallel branch, so a slow export never shifts the rhythm.
//     An operator "export now" / "skip next" counts as that export; the next wait is a
//     fresh 6h Timer, which restarts the rhythm.
//   - BookExport reads the takings and books them with reference "<agreement>/export-<n>"
//     (the ledger deduplicates), 3 attempts. On exhaustion its failure route goes to
//     RecordExportFailure -> AwaitFailureDecision (per-export retry/skip Channel instance).
//   - Progress is one Attribute; every writer takes its lock, no external call is made under it.
//   - The Flow completes when booked+skipped == total.
package sync

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const ExportInterval = 6 * time.Hour

type Failure struct {
	ExportNumber int    `json:"exportNumber"`
	Reason       string `json:"reason"`
	Decision     string `json:"decision,omitempty"` // set once an operator decision is claimed
}

type Progress struct {
	Total   int               `json:"total"`
	Started int               `json:"started"` // exports started or skipped so far
	Booked  int               `json:"booked"`
	Skipped int               `json:"skipped"`
	Done    int               `json:"done"` // booked + skipped
	Failed  []Failure         `json:"failed"`
	Exports map[string]string `json:"exports"` // export number -> booked:<id> | skipped | skipped-by-operator
}

type StartInput struct {
	Total int `json:"total"`
}
type ExportInput struct {
	ExportNumber int `json:"exportNumber"`
}
type BookedInput struct {
	ExportNumber int    `json:"exportNumber"`
	BookingID    string `json:"bookingId"`
}
type Command struct {
	Kind string `json:"kind"` // "now" or "skip"
}
type DecisionInput struct {
	ExportNumber int    `json:"exportNumber"`
	Decision     string `json:"decision"` // "retry" or "skip"
}

var (
	ProgressAttr     = dex.DefineAttribute[Progress]("progress")
	Commands         = dex.DefineChannel[Command]("operator-commands")
	FailureDecisions = dex.DefineChannelMap[string]("failure-decisions")
)

// Ledger/meters access.
type Services struct {
	BaseURL string
	HTTP    *http.Client
}

func NewServices(base string) *Services {
	return &Services{BaseURL: strings.TrimRight(base, "/"), HTTP: &http.Client{Timeout: 2 * time.Hour}}
}

func (s *Services) takings(ctx context.Context, agreement string, n int) (int64, error) {
	u := fmt.Sprintf("%s/meters/takings?agreement_id=%s&export_number=%d", s.BaseURL, url.QueryEscape(agreement), n)
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 {
		return 0, fmt.Errorf("takings: %d %s", resp.StatusCode, body)
	}
	var out struct {
		Amount int64 `json:"amount_cents"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return 0, err
	}
	return out.Amount, nil
}

func (s *Services) book(ctx context.Context, agreement string, n int, amount int64) (string, error) {
	payload, _ := json.Marshal(map[string]any{
		"reference":     Reference(agreement, n),
		"agreement_id":  agreement,
		"export_number": n,
		"amount_cents":  amount,
	})
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+"/ledger/bookings", strings.NewReader(string(payload)))
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(body, &e)
		if e.Error == "" {
			e.Error = string(body)
		}
		return "", fmt.Errorf("ledger %d: %s", resp.StatusCode, e.Error)
	}
	var out struct {
		BookingID string `json:"booking_id"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return "", err
	}
	return out.BookingID, nil
}

// Reference is stable across retries, overlapping attempts and later runs of the agreement.
func Reference(agreement string, n int) string { return fmt.Sprintf("%s/export-%d", agreement, n) }

func loadProgress(ctx dex.Context) (Progress, error) {
	p, err := ProgressAttr.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &nf) {
		return p, err
	}
	if p.Exports == nil {
		p.Exports = map[string]string{}
	}
	return p, nil
}

func saveProgress(ctx dex.Context, p Progress) error {
	p.Done = p.Booked + p.Skipped
	return ProgressAttr.Set(ctx, p)
}

func finishOr(p Progress, next *dex.StepDecision) *dex.StepDecision {
	if p.Booked+p.Skipped >= p.Total {
		return dex.GracefulComplete(fmt.Sprintf("booked=%d skipped=%d", p.Booked, p.Skipped))
	}
	if next == nil {
		return dex.DeadEnd()
	}
	return next
}

func lockProgress() []dex.AttributeLock { return []dex.AttributeLock{dex.LockAttribute(ProgressAttr)} }

// ---- Flow ----

type ParkingSyncAgreementFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewFlow(s *Services) *ParkingSyncAgreementFlow { return &ParkingSyncAgreementFlow{services: s} }

func (f *ParkingSyncAgreementFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startAgreement{}),
		dex.DefineStep(scheduleExport{}),
		dex.DefineStep(bookExport{services: f.services}),
		dex.DefineStep(recordBooking{}),
		dex.DefineStep(recordExportFailure{}),
		dex.DefineStep(awaitFailureDecision{}),
	}
}

func (*ParkingSyncAgreementFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ProgressAttr},
		Channels:   []dex.ChannelDef{Commands, FailureDecisions},
	}
}

func (f *ParkingSyncAgreementFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.ExportNow, nil),
		dex.DefineRPC(f.SkipNextExport, nil),
		dex.DefineRPC(f.DecideFailedExport, &dex.RPCOptions{LockAttributes: lockProgress()}),
		dex.DefineRPC(f.GetAgreementStatus, nil),
	}
}

func (f *ParkingSyncAgreementFlow) command(ctx dex.Context, kind string) (*dex.RPCResult[dex.None], error) {
	p, err := loadProgress(ctx)
	if err != nil {
		return nil, err
	}
	if p.Started >= p.Total {
		return nil, fmt.Errorf("all %d exports have already been started or skipped", p.Total)
	}
	if err := Commands.Publish(ctx, Command{Kind: kind}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (f *ParkingSyncAgreementFlow) ExportNow(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	return f.command(ctx, "now")
}

func (f *ParkingSyncAgreementFlow) SkipNextExport(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	return f.command(ctx, "skip")
}

// DecideFailedExport claims a waiting failure under the progress lock, so a repeated or
// stale decision is rejected instead of staying queued for a later failure.
func (f *ParkingSyncAgreementFlow) DecideFailedExport(ctx dex.Context, in DecisionInput) (*dex.RPCResult[dex.None], error) {
	if in.Decision != "retry" && in.Decision != "skip" {
		return nil, fmt.Errorf("decision must be retry or skip")
	}
	p, err := loadProgress(ctx)
	if err != nil {
		return nil, err
	}
	found := false
	for i := range p.Failed {
		if p.Failed[i].ExportNumber == in.ExportNumber {
			if p.Failed[i].Decision != "" {
				return nil, fmt.Errorf("export %d already has decision %q", in.ExportNumber, p.Failed[i].Decision)
			}
			p.Failed[i].Decision = in.Decision
			found = true
		}
	}
	if !found {
		return nil, fmt.Errorf("export %d is not waiting for a decision", in.ExportNumber)
	}
	if err := saveProgress(ctx, p); err != nil {
		return nil, err
	}
	if err := FailureDecisions.Publish(ctx, strconv.Itoa(in.ExportNumber), in.Decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (f *ParkingSyncAgreementFlow) GetAgreementStatus(ctx dex.Context, _ dex.None) (*dex.RPCResult[Progress], error) {
	p, err := loadProgress(ctx)
	if err != nil {
		return nil, err
	}
	p.Done = p.Booked + p.Skipped
	if p.Failed == nil {
		p.Failed = []Failure{}
	}
	return &dex.RPCResult[Progress]{Output: p}, nil
}

// ---- Steps ----

// dex:group Agreement
// dex:explanation text:"Records the agreement size and starts the 6-hour export schedule."
type startAgreement struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (startAgreement) Execute(ctx dex.Context, in StartInput) (*dex.StepDecision, error) {
	if in.Total <= 0 {
		return dex.ForceFail("total exports must be positive"), nil
	}
	if err := saveProgress(ctx, Progress{Total: in.Total, Exports: map[string]string{}, Failed: []Failure{}}); err != nil {
		return nil, err
	}
	return dex.GoTo(scheduleExport{}, ExportInput{ExportNumber: 1}), nil
}

// dex:group Schedule
// dex:explanation text:"Waits 6 hours or an operator command, then starts or skips this export and schedules the next."
type scheduleExport struct {
	dex.StepDefaults
}

func (scheduleExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockProgress()}
}

func (scheduleExport) WaitFor(_ dex.Context, _ ExportInput) (*dex.Wait, error) {
	return dex.AnyOf(dex.Timer(ExportInterval), Commands.ForOne()), nil
}

func (scheduleExport) Execute(ctx dex.Context, in ExportInput) (*dex.StepDecision, error) {
	kind := "now"
	if !ctx.HasTimerFired() {
		cmds, err := Commands.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(cmds) > 0 {
			kind = cmds[0].Kind
		}
	}
	p, err := loadProgress(ctx)
	if err != nil {
		return nil, err
	}
	n := in.ExportNumber
	p.Started = n
	var next *dex.StepDecision
	if kind == "skip" {
		p.Skipped++
		p.Exports[strconv.Itoa(n)] = "skipped-by-operator"
		if n < p.Total {
			next = dex.GoTo(scheduleExport{}, ExportInput{ExportNumber: n + 1})
		}
		if err := saveProgress(ctx, p); err != nil {
			return nil, err
		}
		return finishOr(p, next), nil
	}
	if err := saveProgress(ctx, p); err != nil {
		return nil, err
	}
	if n < p.Total {
		return dex.GoToMany(
			dex.MovementOf(bookExport{}, in),
			dex.MovementOf(scheduleExport{}, ExportInput{ExportNumber: n + 1}),
		), nil
	}
	return dex.GoTo(bookExport{}, in), nil
}

// dex:group Export
// dex:explanation text:"Reads the period's takings and books them once in the treasury ledger by a stable reference."
type bookExport struct {
	dex.StepDefaultsNoWaitFor[ExportInput]
	services *Services
}

func (bookExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 150 * time.Minute, // ledger answers within 2h
		HeartbeatTimeout:     150 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3, InitialInterval: 10 * time.Second, BackoffCoefficient: 2},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordExportFailure{}, nil),
	}
}

func (s bookExport) Execute(ctx dex.Context, in ExportInput) (*dex.StepDecision, error) {
	amount, err := s.services.takings(ctx, ctx.FlowID(), in.ExportNumber)
	if err != nil {
		return nil, err
	}
	id, err := s.services.book(ctx, ctx.FlowID(), in.ExportNumber, amount)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(recordBooking{}, BookedInput{ExportNumber: in.ExportNumber, BookingID: id}), nil
}

// dex:group Export
// dex:explanation text:"Counts a booked export in the agreement progress and completes the agreement after the last one."
type recordBooking struct {
	dex.StepDefaultsNoWaitFor[BookedInput]
}

func (recordBooking) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockProgress()}
}

func (recordBooking) Execute(ctx dex.Context, in BookedInput) (*dex.StepDecision, error) {
	p, err := loadProgress(ctx)
	if err != nil {
		return nil, err
	}
	p.Booked++
	p.Exports[strconv.Itoa(in.ExportNumber)] = "booked:" + in.BookingID
	if err := saveProgress(ctx, p); err != nil {
		return nil, err
	}
	return finishOr(p, nil), nil
}

// dex:group Failure
// dex:explanation text:"Records which export failed and why so the on-call operator can see it."
type recordExportFailure struct {
	dex.StepDefaultsNoWaitFor[ExportInput]
}

func (recordExportFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockProgress()}
}

func (recordExportFailure) Execute(ctx dex.Context, in ExportInput) (*dex.StepDecision, error) {
	reason := "unknown failure"
	if e := ctx.RecoveryError(); e != nil {
		reason = e.Detail
	}
	p, err := loadProgress(ctx)
	if err != nil {
		return nil, err
	}
	p.Failed = append(p.Failed, Failure{ExportNumber: in.ExportNumber, Reason: reason})
	if err := saveProgress(ctx, p); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFailureDecision{}, in), nil
}

// dex:group Failure
// dex:explanation text:"Waits for the operator's retry or skip decision for one failed export and applies it."
type awaitFailureDecision struct {
	dex.StepDefaults
}

func (awaitFailureDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockProgress()}
}

func (awaitFailureDecision) WaitFor(_ dex.Context, in ExportInput) (*dex.Wait, error) {
	return dex.Until(FailureDecisions.ForOne(strconv.Itoa(in.ExportNumber))), nil
}

func (awaitFailureDecision) Execute(ctx dex.Context, in ExportInput) (*dex.StepDecision, error) {
	res, err := FailureDecisions.GetConditionResults(ctx, strconv.Itoa(in.ExportNumber))
	if err != nil {
		return nil, err
	}
	p, err := loadProgress(ctx)
	if err != nil {
		return nil, err
	}
	kept := []Failure{}
	for _, f := range p.Failed {
		if f.ExportNumber != in.ExportNumber {
			kept = append(kept, f)
		}
	}
	p.Failed = kept
	if len(res) > 0 && res[0] == "skip" {
		p.Skipped++
		p.Exports[strconv.Itoa(in.ExportNumber)] = "skipped-after-failure"
		if err := saveProgress(ctx, p); err != nil {
			return nil, err
		}
		return finishOr(p, nil), nil
	}
	if err := saveProgress(ctx, p); err != nil {
		return nil, err
	}
	return dex.GoTo(bookExport{}, in), nil
}
