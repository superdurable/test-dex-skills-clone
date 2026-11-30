// Package parking implements the parking-meter to treasury-ledger sync agreement.
package parking

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const defaultIntervalSeconds = 6 * 3600

// Export states kept per export number.
const (
	StateInProgress = "in-progress" // dispatched, being booked (or retrying)
	StateFailed     = "failed"      // ledger still rejects; waits for operator decision
	StateDecided    = "decided"     // operator decision accepted, not yet applied
	StateBooked     = "booked"
	StateSkipped    = "skipped"
)

type StartInput struct {
	// TotalExports is the fixed number of exports of this agreement.
	TotalExports int `json:"totalExports"`
	// IntervalSeconds is the export rhythm; 0 means 6 hours. Only tests change it.
	IntervalSeconds int `json:"intervalSeconds,omitempty"`
}

type ExportRecord struct {
	State     string    `json:"state"`
	Reason    string    `json:"reason,omitempty"`
	FailedAt  time.Time `json:"failedAt,omitempty"`
	BookingID string    `json:"bookingId,omitempty"`
	Amount    int64     `json:"amountCents,omitempty"`
	Trigger   string    `json:"trigger,omitempty"` // timer, operator-now, operator-skip, operator-skip-failed
	Failures  int       `json:"failures,omitempty"`
}

type OperatorRequest struct {
	Operator string `json:"operator,omitempty"`
}

type FailedExportDecision struct {
	Export   int    `json:"export"`
	Operator string `json:"operator,omitempty"`
}

type FailedExport struct {
	Export   int       `json:"export"`
	Reason   string    `json:"reason"`
	FailedAt time.Time `json:"failedAt"`
}

type AgreementStatus struct {
	AgreementID      string         `json:"agreementId"`
	TotalExports     int            `json:"totalExports"`
	ScheduledExports int            `json:"scheduledExports"` // exports whose turn has come (booked, skipped, running or failed)
	DoneExports      int            `json:"doneExports"`      // booked + skipped
	BookedExports    int            `json:"bookedExports"`
	SkippedExports   int            `json:"skippedExports"`
	InProgress       int            `json:"inProgressExports"`
	NextExport       int            `json:"nextExport"` // 0 when every export has been scheduled
	NextDueAt        *time.Time     `json:"nextDueAt,omitempty"`
	FailedExports    []FailedExport `json:"failedExportsAwaitingDecision"`
	Finished         bool           `json:"finished"` // all exports booked or skipped
}

var (
	TotalExports = dex.DefineAttribute[int]("total-exports")
	IntervalSecs = dex.DefineAttribute[int]("interval-seconds")
	NextExport   = dex.DefineAttribute[int]("next-export")
	NextDueAt    = dex.DefineAttribute[time.Time]("next-due-at")
	// ExportStatus holds one record per export number; no two Steps write the same instance concurrently.
	ExportStatus = dex.DefineAttributeMap[ExportRecord]("export-status")

	ExportNowRequests = dex.DefineChannel[OperatorRequest]("export-now-requests")
	SkipNextRequests  = dex.DefineChannel[OperatorRequest]("skip-next-requests")
	RetryDecisions    = dex.DefineChannelMap[OperatorRequest]("retry-failed-export")
	SkipDecisions     = dex.DefineChannelMap[OperatorRequest]("skip-failed-export")
)

// Services are the external endpoints.
type Services struct {
	BaseURL string
	HTTP    *http.Client
}

type ParkingSyncAgreementFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewFlow(services *Services) *ParkingSyncAgreementFlow {
	return &ParkingSyncAgreementFlow{services: services}
}

func (f *ParkingSyncAgreementFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startAgreement{}),
		dex.DefineStep(awaitExportDue{}),
		dex.DefineStep(bookExport{services: f.services}),
		dex.DefineStep(recordExportFailure{}),
		dex.DefineStep(awaitExportDecision{}),
	}
}

func (*ParkingSyncAgreementFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{TotalExports, IntervalSecs, NextExport, NextDueAt, ExportStatus},
		Channels:   []dex.ChannelDef{ExportNowRequests, SkipNextRequests, RetryDecisions, SkipDecisions},
	}
}

func (f *ParkingSyncAgreementFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RequestExportNow, nil),
		dex.DefineRPC(f.RequestSkipNextExport, nil),
		dex.DefineRPC(f.RetryFailedExport, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.SkipFailedExport, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.GetAgreementStatus, &dex.RPCOptions{LoadAttributeMaps: []dex.AttributeDef{ExportStatus}}),
	}
}

func exportKey(n int) string { return strconv.Itoa(n) }

func interval(secs int) time.Duration {
	if secs <= 0 {
		secs = defaultIntervalSeconds
	}
	return time.Duration(secs) * time.Second
}

// ---------------------------------------------------------------- steps

type schedule struct {
	Next   int       `json:"next"`   // export number to schedule next
	Anchor time.Time `json:"anchor"` // rhythm origin: next export is due at Anchor + interval
}

type exportInput struct {
	Export int `json:"export"`
}

// dex:group group-id:agreement group-label:"Agreement"
// dex:explanation text:"Records the agreement size and starts the 6-hour export rhythm."
type startAgreement struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (startAgreement) Execute(ctx dex.Context, in StartInput) (*dex.StepDecision, error) {
	if in.TotalExports < 1 {
		return dex.ForceFail("totalExports must be at least 1"), nil
	}
	anchor := ctx.FlowStartedAt()
	if err := writeSchedule(ctx, in.TotalExports, in.IntervalSeconds, 1, anchor); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitExportDue{}, schedule{Next: 1, Anchor: anchor}), nil
}

func writeSchedule(ctx dex.Context, total, intervalSeconds, next int, anchor time.Time) error {
	if next == 1 {
		if err := TotalExports.Set(ctx, total); err != nil {
			return err
		}
		if err := IntervalSecs.Set(ctx, intervalSeconds); err != nil {
			return err
		}
	}
	if err := NextExport.Set(ctx, next); err != nil {
		return err
	}
	return NextDueAt.Set(ctx, anchor.Add(interval(intervalSeconds)))
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Waits for the next export to be due, or for an operator to export now or skip it, then dispatches it and restarts the wait."
type awaitExportDue struct {
	dex.StepDefaults
}

func (awaitExportDue) WaitFor(ctx dex.Context, in schedule) (*dex.Wait, error) {
	secs, err := IntervalSecs.Get(ctx)
	if err != nil {
		return nil, err
	}
	due := in.Anchor.Add(interval(secs))
	remaining := time.Until(due)
	d := time.Duration(remaining.Seconds()+0.999) * time.Second
	if d < time.Second {
		d = time.Second
	}
	return dex.AnyOf(dex.Timer(d), ExportNowRequests.ForOne(), SkipNextRequests.ForOne()), nil
}

func (awaitExportDue) Execute(ctx dex.Context, in schedule) (*dex.StepDecision, error) {
	total, err := TotalExports.Get(ctx)
	if err != nil {
		return nil, err
	}
	secs, err := IntervalSecs.Get(ctx)
	if err != nil {
		return nil, err
	}
	var nextAnchor time.Time
	trigger := "timer"
	skip := false
	if ctx.HasTimerFired() {
		// A slow or late export never shifts the rhythm: the next anchor is the scheduled time.
		nextAnchor = in.Anchor.Add(interval(secs))
	} else {
		nextAnchor = time.Now().UTC().Truncate(time.Second)
		nows, err := ExportNowRequests.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(nows) > 0 {
			trigger = "operator-now"
		} else {
			trigger = "operator-skip"
			skip = true
		}
	}
	n := in.Next
	rec := ExportRecord{State: StateInProgress, Trigger: trigger}
	if skip {
		rec.State = StateSkipped
	}
	if err := ExportStatus.Set(ctx, exportKey(n), rec); err != nil {
		return nil, err
	}
	last := n >= total
	if last {
		if err := NextExport.Set(ctx, 0); err != nil {
			return nil, err
		}
		if err := NextDueAt.Delete(ctx); err != nil {
			return nil, err
		}
	} else if err := writeSchedule(ctx, total, secs, n+1, nextAnchor); err != nil {
		return nil, err
	}
	switch {
	case skip && last:
		return dex.GracefulComplete(nil), nil
	case skip:
		return dex.GoTo(awaitExportDue{}, schedule{Next: n + 1, Anchor: nextAnchor}), nil
	case last:
		return dex.GoTo(bookExport{}, exportInput{Export: n}), nil
	default:
		return dex.GoToMany(
			dex.MovementOf(bookExport{}, exportInput{Export: n}),
			dex.MovementOf(awaitExportDue{}, schedule{Next: n + 1, Anchor: nextAnchor}),
		), nil
	}
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Reads the takings of one export and books them once in the treasury ledger under a fixed reference."
type bookExport struct {
	dex.StepDefaultsNoWaitFor[exportInput]
	services *Services
}

func (bookExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		// An export can take up to 2 hours; one booking call answers within 2 hours.
		ExecuteMethodTimeout: 3 * time.Hour,
		HeartbeatTimeout:     3 * time.Hour,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    10 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    time.Minute,
			MaximumAttempts:    3,
			TotalDuration:      12 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordExportFailure{}, nil),
	}
}

func (s bookExport) Execute(ctx dex.Context, in exportInput) (*dex.StepDecision, error) {
	agreementID := ctx.FlowID()
	amount, err := s.services.takings(ctx, agreementID, in.Export)
	if err != nil {
		return nil, err
	}
	// The reference is stable across retries, operator retries and Worker crashes.
	reference := fmt.Sprintf("%s-export-%d", agreementID, in.Export)
	bookingID, err := s.services.book(ctx, reference, agreementID, in.Export, amount)
	if err != nil {
		return nil, err
	}
	rec := ExportRecord{State: StateBooked, BookingID: bookingID, Amount: amount}
	if err := ExportStatus.Set(ctx, exportKey(in.Export), rec); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(nil), nil
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Records which export the ledger rejected and why, so the on-call operator can see it."
type recordExportFailure struct {
	dex.StepDefaultsNoWaitFor[exportInput]
}

func (recordExportFailure) Execute(ctx dex.Context, in exportInput) (*dex.StepDecision, error) {
	reason := "unknown failure"
	if f := ctx.RecoveryError(); f != nil {
		reason = f.Detail
		if f.IsMethodTimeout() || f.IsHeartbeatTimeout() {
			reason = "export timed out: " + f.Detail
		}
	}
	rec := ExportRecord{State: StateFailed, Reason: reason, FailedAt: time.Now().UTC()}
	if err := ExportStatus.Set(ctx, exportKey(in.Export), rec); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitExportDecision{}, in), nil
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Waits for the operator to retry or skip this failed export, independently of every other export."
type awaitExportDecision struct {
	dex.StepDefaults
}

func (awaitExportDecision) WaitFor(_ dex.Context, in exportInput) (*dex.Wait, error) {
	key := exportKey(in.Export)
	return dex.AnyOf(RetryDecisions.ForOne(key), SkipDecisions.ForOne(key)), nil
}

func (awaitExportDecision) Execute(ctx dex.Context, in exportInput) (*dex.StepDecision, error) {
	key := exportKey(in.Export)
	retries, err := RetryDecisions.GetConditionResults(ctx, key)
	if err != nil {
		return nil, err
	}
	if len(retries) > 0 {
		if err := ExportStatus.Set(ctx, key, ExportRecord{State: StateInProgress}); err != nil {
			return nil, err
		}
		return dex.GoTo(bookExport{}, in), nil
	}
	if err := ExportStatus.Set(ctx, key, ExportRecord{State: StateSkipped, Trigger: "operator-skip-failed"}); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(nil), nil
}

// ---------------------------------------------------------------- RPCs

func (*ParkingSyncAgreementFlow) RequestExportNow(ctx dex.Context, req OperatorRequest) (*dex.RPCResult[dex.None], error) {
	if err := requireOpenSchedule(ctx); err != nil {
		return nil, err
	}
	if err := ExportNowRequests.Publish(ctx, req); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*ParkingSyncAgreementFlow) RequestSkipNextExport(ctx dex.Context, req OperatorRequest) (*dex.RPCResult[dex.None], error) {
	if err := requireOpenSchedule(ctx); err != nil {
		return nil, err
	}
	if err := SkipNextRequests.Publish(ctx, req); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func requireOpenSchedule(ctx dex.Context) error {
	next, err := NextExport.Get(ctx)
	if err != nil {
		return err
	}
	if next == 0 {
		return errors.New("every export of this agreement has already been scheduled")
	}
	return nil
}

// RetryFailedExport and SkipFailedExport must be invoked with DecisionOptions so the one export
// instance is locked and loaded; the claim and the publish commit together.
// dex:invocation-load attribute-map:export-status
func (*ParkingSyncAgreementFlow) RetryFailedExport(ctx dex.Context, d FailedExportDecision) (*dex.RPCResult[dex.None], error) {
	return decideFailed(ctx, d, RetryDecisions)
}

// dex:invocation-load attribute-map:export-status
func (*ParkingSyncAgreementFlow) SkipFailedExport(ctx dex.Context, d FailedExportDecision) (*dex.RPCResult[dex.None], error) {
	return decideFailed(ctx, d, SkipDecisions)
}

func decideFailed(ctx dex.Context, d FailedExportDecision, ch dex.ChannelMap[OperatorRequest]) (*dex.RPCResult[dex.None], error) {
	key := exportKey(d.Export)
	rec, err := ExportStatus.Get(ctx, key)
	if err != nil {
		return nil, fmt.Errorf("export %d is unknown: %w", d.Export, err)
	}
	if rec.State != StateFailed {
		return nil, fmt.Errorf("export %d is not waiting for a decision (state %q)", d.Export, rec.State)
	}
	rec.State = StateDecided
	if err := ExportStatus.Set(ctx, key, rec); err != nil {
		return nil, err
	}
	if err := ch.Publish(ctx, key, OperatorRequest{Operator: d.Operator}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// DecisionOptions locks and loads the export instance a decision RPC touches.
func DecisionOptions(export int) dex.RPCInvokeOptions {
	key := exportKey(export)
	return dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(ExportStatus, key)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{ExportStatus.Load(key)},
	}
}

func (*ParkingSyncAgreementFlow) GetAgreementStatus(ctx dex.Context, _ dex.None) (*dex.RPCResult[AgreementStatus], error) {
	st := AgreementStatus{AgreementID: ctx.FlowID(), FailedExports: []FailedExport{}}
	var nf *dex.AttributeNotFoundError
	if v, err := TotalExports.Get(ctx); err == nil {
		st.TotalExports = v
	} else if !errors.As(err, &nf) {
		return nil, err
	}
	if v, err := NextExport.Get(ctx); err == nil {
		st.NextExport = v
	} else if !errors.As(err, &nf) {
		return nil, err
	}
	if v, err := NextDueAt.Get(ctx); err == nil && st.NextExport != 0 {
		st.NextDueAt = &v
	} else if err != nil && !errors.As(err, &nf) {
		return nil, err
	}
	for n := 1; n <= st.TotalExports; n++ {
		rec, err := ExportStatus.Get(ctx, exportKey(n))
		if err != nil {
			if errors.As(err, &nf) {
				continue
			}
			return nil, err
		}
		st.ScheduledExports++
		switch rec.State {
		case StateBooked:
			st.BookedExports++
		case StateSkipped:
			st.SkippedExports++
		case StateFailed:
			st.FailedExports = append(st.FailedExports, FailedExport{Export: n, Reason: rec.Reason, FailedAt: rec.FailedAt})
		default:
			st.InProgress++
		}
	}
	st.DoneExports = st.BookedExports + st.SkippedExports
	st.Finished = st.TotalExports > 0 && st.DoneExports == st.TotalExports
	return &dex.RPCResult[AgreementStatus]{Output: st}, nil
}

// ---------------------------------------------------------------- external services

func (s *Services) takings(ctx context.Context, agreementID string, export int) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Hour)
	defer cancel()
	q := url.Values{"agreement_id": {agreementID}, "export_number": {strconv.Itoa(export)}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.BaseURL+"/meters/takings?"+q.Encode(), nil)
	if err != nil {
		return 0, err
	}
	body, status, err := s.do(req)
	if err != nil {
		return 0, fmt.Errorf("meter takings: %w", err)
	}
	if status != http.StatusOK {
		return 0, fmt.Errorf("meter takings: HTTP %d: %s", status, errText(body))
	}
	var out struct {
		Amount int64 `json:"amount_cents"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return 0, fmt.Errorf("meter takings: bad response: %w", err)
	}
	return out.Amount, nil
}

func (s *Services) book(ctx context.Context, reference, agreementID string, export int, amount int64) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Hour+5*time.Minute)
	defer cancel()
	payload, _ := json.Marshal(map[string]any{
		"reference": reference, "agreement_id": agreementID, "export_number": export, "amount_cents": amount,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+"/ledger/bookings", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	body, status, err := s.do(req)
	if err != nil {
		return "", fmt.Errorf("ledger booking: %w", err)
	}
	if status != http.StatusOK {
		return "", fmt.Errorf("ledger booking failed (HTTP %d): %s", status, errText(body))
	}
	var out struct {
		BookingID string `json:"booking_id"`
	}
	if err := json.Unmarshal(body, &out); err != nil || out.BookingID == "" {
		return "", fmt.Errorf("ledger booking: bad response %q", body)
	}
	return out.BookingID, nil
}

func (s *Services) do(req *http.Request) ([]byte, int, error) {
	c := s.HTTP
	if c == nil {
		c = http.DefaultClient
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return b, resp.StatusCode, err
}

func errText(body []byte) string {
	var e struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &e) == nil && e.Error != "" {
		return e.Error
	}
	return string(body)
}
