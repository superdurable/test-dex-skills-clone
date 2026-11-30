// Package meter handles the readings of one smart water meter.
//
// One MeterReadingsFlow run exists per meter while it has unhandled readings.
// The Flow ID is "meter-<meterID>". The run starts with the first reading of a
// burst, handles every reading in arrival order (add to consumption record,
// then leak check) and closes when its queue is empty. A quiet meter has no
// run, no Timer, and no open wait.
package meter

import (
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Reading is one meter reading as handed over by the gateway.
type Reading struct {
	MeterID  string  `json:"meterId"`
	Sequence int64   `json:"sequence"`
	Volume   float64 `json:"volume"`
}

// Reference is the identity the consumption service uses to ignore repeats.
func (reading Reading) Reference() string {
	return reading.MeterID + "/" + strconv.FormatInt(reading.Sequence, 10)
}

// FlowIDFor returns the Flow ID of a meter.
func FlowIDFor(meterID string) string { return "meter-" + meterID }

// Status values of a run.
const (
	StatusHandling       = "handling"
	StatusNeedsAttention = "needs-attention"
)

// Recovery decisions an operator can give for a failed reading.
const (
	DecisionRetry = "retry"
	DecisionSkip  = "skip"
)

type FailedReadingDecision struct {
	Decision string `json:"decision"`
}

// MeterProgress is what operators read while readings are handled.
type MeterProgress struct {
	Status         string `json:"status"`
	HandledCount   int64  `json:"handledCount"`
	WaitingCount   int    `json:"waitingCount"`
	LastHandledSeq int64  `json:"lastHandledSequence"`
}

var (
	// PendingReadings holds accepted readings not yet started, in arrival order.
	PendingReadings = dex.DefineChannel[Reading]("pending-readings")
	// RecoveryDecisions carries the operator's decision for a failed reading.
	RecoveryDecisions = dex.DefineChannel[FailedReadingDecision]("recovery-decisions")

	// ReadingStatus is the run status.
	ReadingStatus = dex.DefineAttribute[string]("reading-status")
	// HandledCount is the number of readings fully handled in this run.
	HandledCount = dex.DefineAttribute[int64]("handled-count")
	// LastHandledSequence is the sequence of the most recently handled reading.
	LastHandledSequence = dex.DefineAttribute[int64]("last-handled-sequence")
	// RecentHandledSequences are the latest handled sequences of this run, used to
	// ignore gateway repeats. Bounded by recentSequenceLimit.
	RecentHandledSequences = dex.DefineAttribute[[]int64]("recent-handled-sequences")
)

const recentSequenceLimit = 1000

const meterWorkTimeout = 30 * time.Second

// MeterReadingsFlow handles the readings of one meter.
type MeterReadingsFlow struct {
	dex.FlowDefaults
	consumption ConsumptionService
	leaks       LeakDetectionService
}

func NewMeterReadingsFlow(consumption ConsumptionService, leaks LeakDetectionService) *MeterReadingsFlow {
	return &MeterReadingsFlow{consumption: consumption, leaks: leaks}
}

func (flow *MeterReadingsFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(addReadingToConsumption{consumption: flow.consumption}),
		dex.DefineStep(checkReadingForLeak{leaks: flow.leaks}),
		dex.DefineStep(awaitNextReading{}),
		dex.DefineStep(awaitFailedReadingDecision{}),
	}
}

func (*MeterReadingsFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ReadingStatus, HandledCount, LastHandledSequence, RecentHandledSequences},
		Channels:   []dex.ChannelDef{PendingReadings, RecoveryDecisions},
	}
}

func (flow *MeterReadingsFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.AcceptReading, nil),
		dex.DefineRPC(flow.GetMeterProgress, &dex.RPCOptions{
			LoadChannels: []dex.ChannelDef{PendingReadings},
		}),
		dex.DefineRPC(flow.ResolveFailedReading, &dex.RPCOptions{
			Action: dex.DefineAction("Resolve failed reading",
				dex.WhenAttributeMatches(ReadingStatus, dex.AttributeMatchEqual(StatusNeedsAttention)),
				dex.ActionRequiresPermission("meter.resolve-failed-reading")),
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// AcceptReading queues a reading behind the ones already accepted. It only
// validates and publishes; the handling Steps are the single consumer.
func (*MeterReadingsFlow) AcceptReading(ctx dex.Context, reading Reading) (*dex.RPCResult[dex.None], error) {
	if reading.MeterID == "" || reading.Sequence < 0 {
		return nil, errors.New("reading needs a meter ID and a non-negative sequence")
	}
	if err := PendingReadings.Publish(ctx, reading); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// GetMeterProgress is a read-only view of how many readings are done.
func (*MeterReadingsFlow) GetMeterProgress(ctx dex.Context, _ dex.None) (*dex.RPCResult[MeterProgress], error) {
	status, err := readOrZero(ReadingStatus.Get(ctx))
	if err != nil {
		return nil, err
	}
	handled, err := readOrZero(HandledCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	lastSequence, err := readOrZero(LastHandledSequence.Get(ctx))
	if err != nil {
		return nil, err
	}
	pending, err := PendingReadings.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[MeterProgress]{Output: MeterProgress{
		Status: status, HandledCount: handled, WaitingCount: len(pending), LastHandledSeq: lastSequence,
	}}, nil
}

// ResolveFailedReading is the operator Action for a reading whose handling
// failed after all retries: retry it, or skip it.
// dex:input field-name:decision value-type:string source:user required:true description:"retry or skip"
func (*MeterReadingsFlow) ResolveFailedReading(ctx dex.Context, input FailedReadingDecision) (*dex.RPCResult[dex.None], error) {
	if input.Decision != DecisionRetry && input.Decision != DecisionSkip {
		return nil, errors.New("decision must be retry or skip")
	}
	if err := RecoveryDecisions.Publish(ctx, input); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:field attribute-key:handled-count value-type:int64 editable:false description:"Readings handled in this run" ui-slot:status
func (*MeterReadingsFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	handled, err := readOrZero(HandledCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"handled-count": handled}}, nil
}

// dex:field attribute-key:reading-status value-type:string editable:false description:"Run status" ui-slot:status
// dex:field attribute-key:handled-count value-type:int64 editable:false description:"Readings handled in this run"
// dex:field attribute-key:last-handled-sequence value-type:int64 editable:false description:"Highest sequence handled"
func (*MeterReadingsFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := readOrZero(ReadingStatus.Get(ctx))
	if err != nil {
		return nil, err
	}
	handled, err := readOrZero(HandledCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	lastSequence, err := readOrZero(LastHandledSequence.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"reading-status":        status,
		"handled-count":         handled,
		"last-handled-sequence": lastSequence,
	}}, nil
}

func readOrZero[T any](value T, err error) (T, error) {
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		var zero T
		return zero, nil
	}
	return value, err
}

func handlingOptions(failureStep *dex.ExecuteFailure) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: meterWorkTimeout,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    5,
			TotalDuration:      5 * time.Minute,
		},
		ExecuteFailure: failureStep,
	}
}

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Adds the reading to the household's consumption record, idempotently by meter and sequence."
type addReadingToConsumption struct {
	dex.StepDefaultsNoWaitFor[Reading]
	consumption ConsumptionService
}

func (addReadingToConsumption) GetStepOptions() *dex.StepOptions {
	return handlingOptions(dex.ProceedToOnExecuteFailure(awaitFailedReadingDecision{}, nil))
}

func (step addReadingToConsumption) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	if err := ReadingStatus.Set(ctx, StatusHandling); err != nil {
		return nil, err
	}
	if err := step.consumption.AddReading(ctx, reading.Reference(), reading.MeterID, reading.Volume); err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	return dex.GoTo(checkReadingForLeak{}, reading), nil
}

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Checks the recorded reading for a leak, counts it as done, then continues with the next queued reading or closes the run."
type checkReadingForLeak struct {
	dex.StepDefaultsNoWaitFor[Reading]
	leaks LeakDetectionService
}

func (checkReadingForLeak) GetStepOptions() *dex.StepOptions {
	return handlingOptions(dex.ProceedToOnExecuteFailure(awaitFailedReadingDecision{}, nil))
}

func (step checkReadingForLeak) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	if _, err := step.leaks.CheckForLeak(ctx, reading.MeterID, reading.Sequence, reading.Volume); err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	handled, err := readOrZero(HandledCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	handled++
	if err := HandledCount.Set(ctx, handled); err != nil {
		return nil, err
	}
	if err := LastHandledSequence.Set(ctx, reading.Sequence); err != nil {
		return nil, err
	}
	recent, err := readOrZero(RecentHandledSequences.Get(ctx))
	if err != nil {
		return nil, err
	}
	recent = append(recent, reading.Sequence)
	if len(recent) > recentSequenceLimit {
		recent = recent[len(recent)-recentSequenceLimit:]
	}
	if err := RecentHandledSequences.Set(ctx, recent); err != nil {
		return nil, err
	}
	// Completes only if no reading was accepted meanwhile; otherwise it continues.
	return dex.ForceCompleteIfChannelsEmpty(handled,
		[]dex.ChannelDef{PendingReadings},
		dex.MovementOf(awaitNextReading{}, nil)), nil
}

// dex:group group-id:handle group-label:"Handle reading"
// dex:explanation text:"Takes the next accepted reading in arrival order and starts handling it, ignoring a repeat of an already handled one."
type awaitNextReading struct {
	dex.StepDefaults
}

func (awaitNextReading) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(PendingReadings.ForOne()), nil
}

func (awaitNextReading) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	readings, err := PendingReadings.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	reading := readings[0]
	recent, err := readOrZero(RecentHandledSequences.Get(ctx))
	if err != nil {
		return nil, err
	}
	if !slices.Contains(recent, reading.Sequence) {
		return dex.GoTo(addReadingToConsumption{}, reading), nil
	}
	// A gateway repeat of a handled reading: skip it, then continue or close.
	handled, err := readOrZero(HandledCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(handled,
		[]dex.ChannelDef{PendingReadings},
		dex.MovementOf(awaitNextReading{}, nil)), nil
}

// dex:group group-id:recover group-label:"Recover"
// dex:explanation text:"Holds a reading whose handling failed until an operator chooses to retry or skip it."
type awaitFailedReadingDecision struct {
	dex.StepDefaults
}

func (awaitFailedReadingDecision) WaitFor(ctx dex.Context, _ Reading) (*dex.Wait, error) {
	if err := ReadingStatus.Set(ctx, StatusNeedsAttention); err != nil {
		return nil, err
	}
	return dex.Until(RecoveryDecisions.ForOne()), nil
}

func (awaitFailedReadingDecision) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	decisions, err := RecoveryDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if decisions[0].Decision == DecisionRetry {
		return dex.GoTo(addReadingToConsumption{}, reading), nil
	}
	if err := ReadingStatus.Set(ctx, StatusHandling); err != nil {
		return nil, err
	}
	// Skipped: later readings of this meter continue (or the run closes).
	handled, err := readOrZero(HandledCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(handled,
		[]dex.ChannelDef{PendingReadings},
		dex.MovementOf(awaitNextReading{}, nil)), nil
}
