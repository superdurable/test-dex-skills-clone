package survey

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	studyState  = dex.DefineAttribute[StudyState]("study-state")
	studyPanels = dex.DefineAttribute[[]trackedPanel]("study-panels")
)

type trackedPanel struct {
	PanelID       string  `json:"panel_id"`
	Number        string  `json:"number"`
	RunID         string  `json:"run_id,omitempty"`
	Outcome       Outcome `json:"outcome"`
	StopRequested bool    `json:"stop_requested,omitempty"`
}

type StudyFlow struct {
	dex.FlowDefaults
	client    func() *dex.Client
	fieldwork *FieldworkFlow
}

func (f *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(BeginStudy{}),
		dex.DefineStep(LaunchPanels{client: f.client, fieldwork: f.fieldwork}),
		dex.DefineStep(WatchStudy{client: f.client}),
		dex.DefineStep(CloseQuickStudy{client: f.client, fieldwork: f.fieldwork}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{studyState, studyPanels}}
}

func (f *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (*StudyFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:study-state value-type:json editable:false description:"Study status and report"
func (*StudyFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	state, err := studyState.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"study-state": state}}, nil
}

// dex:group group-id:launch group-label:"Launch study"
// dex:explanation text:"Record the panel roster and queue its fieldwork."
type BeginStudy struct {
	dex.StepDefaultsNoWaitFor[StudyInput]
}

func (BeginStudy) Execute(ctx dex.Context, input StudyInput) (*dex.StepDecision, error) {
	panels := make([]trackedPanel, len(input.Panels))
	for i, panel := range input.Panels {
		panels[i] = trackedPanel{PanelID: panel, Number: fieldworkNumber(input.Number, panel)}
	}
	if err := studyPanels.Set(ctx, panels); err != nil {
		return nil, err
	}
	return dex.GoTo(LaunchPanels{}, input), nil
}

// dex:group group-id:launch group-label:"Launch study"
// dex:explanation text:"Start or join every panel's independently addressable fieldwork."
type LaunchPanels struct {
	dex.StepDefaultsNoWaitFor[StudyInput]
	client    func() *dex.Client
	fieldwork *FieldworkFlow
}

func (LaunchPanels) GetStepOptions() *dex.StepOptions { return studyStepOptions() }

func (s LaunchPanels) Execute(ctx dex.Context, input StudyInput) (*dex.StepDecision, error) {
	panels, err := studyPanels.Get(ctx)
	if err != nil {
		return nil, err
	}
	err = forPanels(panels, func(panel *trackedPanel) error {
		if panel.RunID != "" || panel.Outcome.Terminal() {
			return nil
		}
		return claimPanel(ctx, s.client(), s.fieldwork, input, panel)
	})
	if err != nil {
		log.Printf("study %q dispatch will resume: %v", input.Number, err)
	}
	if err := studyPanels.Set(ctx, panels); err != nil {
		return nil, err
	}
	return dex.GoTo(WatchStudy{}, input), nil
}

var errFieldworkIdentity = errors.New("fieldwork number already belongs to a different panel or questionnaire")

func claimPanel(ctx context.Context, client *dex.Client, flow *FieldworkFlow, input StudyInput, panel *trackedPanel) error {
	callCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	job := FieldworkInput{Number: panel.Number, PanelID: panel.PanelID, Questionnaire: input.Questionnaire}
	runID, err := claimFieldwork(callCtx, client, flow, job)
	if errors.Is(err, errFieldworkIdentity) {
		panel.Outcome = Outcome{Status: Failed, Reason: err.Error()}
		return nil
	}
	if err != nil {
		return err
	}
	panel.RunID = runID
	return nil
}

func claimFieldwork(ctx context.Context, client *dex.Client, flow *FieldworkFlow, job FieldworkInput) (string, error) {
	runID, err := startFieldwork(ctx, client, flow, job, "", nil)
	var conflict *dex.FlowAlreadyStartedError
	if !errors.As(err, &conflict) {
		return runID, err
	}
	info, err := client.DescribeFlow(ctx, fieldworkID(job.Number))
	if err != nil {
		return "", err
	}
	snapshot, err := readFieldwork(ctx, client, job.Number)
	if err != nil {
		return "", err
	}
	if snapshot.state.Input != job {
		return "", errFieldworkIdentity
	}
	if snapshot.state.RunID != "" {
		return snapshot.state.RunID, nil
	}
	// The initial Attribute is readable before the first Step stamps the run ID.
	latest, err := client.DescribeFlow(ctx, fieldworkID(job.Number))
	if err != nil {
		return "", err
	}
	if info.RunID != latest.RunID {
		return "", fmt.Errorf("fieldwork %q changed runs while being claimed", job.Number)
	}
	return info.RunID, nil
}

// dex:group group-id:monitor group-label:"Monitor study"
// dex:explanation text:"Reconcile fieldwork outcomes and apply the study's closing rule."
type WatchStudy struct {
	dex.StepDefaults
	client func() *dex.Client
}

func (WatchStudy) GetStepOptions() *dex.StepOptions { return studyStepOptions() }

func (WatchStudy) WaitFor(_ dex.Context, _ StudyInput) (*dex.Wait, error) {
	return dex.Until(dex.Timer(2 * time.Second)), nil
}

func (s WatchStudy) Execute(ctx dex.Context, input StudyInput) (*dex.StepDecision, error) {
	panels, err := studyPanels.Get(ctx)
	if err != nil {
		return nil, err
	}
	if err := s.reconcile(ctx, panels); err != nil {
		log.Printf("study %q will retry a fieldwork read: %v", input.Number, err)
	}
	if err := studyPanels.Set(ctx, panels); err != nil {
		return nil, err
	}
	ended := terminalCount(panels)
	if ended == len(panels) {
		report, err := finishStudy(ctx, input, panels)
		if err != nil {
			return nil, err
		}
		return dex.GracefulComplete(report), nil
	}
	if input.Kind == "quick" && ended >= (len(panels)+1)/2 {
		if err := studyState.Set(ctx, StudyState{Input: input, Status: "stopping"}); err != nil {
			return nil, err
		}
		return dex.GoTo(CloseQuickStudy{}, quickCloseInput{Study: input, Immediate: true}), nil
	}
	for _, panel := range panels {
		if panel.RunID == "" && !panel.Outcome.Terminal() {
			return dex.GoTo(LaunchPanels{}, input), nil
		}
	}
	return dex.GoTo(WatchStudy{}, input), nil
}

func (s WatchStudy) reconcile(ctx context.Context, panels []trackedPanel) error {
	return forPanels(panels, func(panel *trackedPanel) error {
		if panel.RunID == "" || panel.Outcome.Terminal() {
			return nil
		}
		return refreshPanel(ctx, s.client(), panel)
	})
}

type quickCloseInput struct {
	Study     StudyInput `json:"study"`
	Immediate bool       `json:"immediate"`
}

// dex:group group-id:stop group-label:"Close quick study"
// dex:explanation text:"Stop unfinished fieldwork and confirm each panel's final result."
type CloseQuickStudy struct {
	dex.StepDefaults
	client    func() *dex.Client
	fieldwork *FieldworkFlow
}

func (CloseQuickStudy) GetStepOptions() *dex.StepOptions { return studyStepOptions() }

func (CloseQuickStudy) WaitFor(_ dex.Context, input quickCloseInput) (*dex.Wait, error) {
	if input.Immediate {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(dex.Timer(time.Second)), nil
}

func (s CloseQuickStudy) Execute(ctx dex.Context, closeInput quickCloseInput) (*dex.StepDecision, error) {
	input := closeInput.Study
	panels, err := studyPanels.Get(ctx)
	if err != nil {
		return nil, err
	}
	err = forPanels(panels, func(panel *trackedPanel) error {
		if panel.RunID == "" && !panel.Outcome.Terminal() {
			if err := claimPanel(ctx, s.client(), s.fieldwork, input, panel); err != nil {
				return err
			}
		}
		if panel.Outcome.Terminal() {
			return nil
		}
		if !panel.StopRequested {
			callCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			err := stopFieldwork(callCtx, s.client(), s.fieldwork, panel.Number, panel.RunID)
			cancel()
			if err != nil {
				return err
			}
			panel.StopRequested = true
		}
		return refreshPanel(ctx, s.client(), panel)
	})
	if err != nil {
		log.Printf("study %q will continue stop reconciliation: %v", input.Number, err)
	}
	if err := studyPanels.Set(ctx, panels); err != nil {
		return nil, err
	}
	if terminalCount(panels) == len(panels) {
		report, err := finishStudy(ctx, input, panels)
		if err != nil {
			return nil, err
		}
		return dex.GracefulComplete(report), nil
	}
	return dex.GoTo(CloseQuickStudy{}, quickCloseInput{Study: input}), nil
}

func refreshPanel(ctx context.Context, client *dex.Client, panel *trackedPanel) error {
	callCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	snapshot, err := readFieldwork(callCtx, client, panel.Number)
	if err != nil {
		return err
	}
	if outcome, ok := snapshot.history[panel.RunID]; ok {
		panel.Outcome = outcome
	} else if snapshot.state.RunID == panel.RunID {
		panel.Outcome = snapshot.state.Outcome
	}
	return nil
}

func terminalCount(panels []trackedPanel) int {
	count := 0
	for _, panel := range panels {
		if panel.Outcome.Terminal() {
			count++
		}
	}
	return count
}

func finishStudy(ctx dex.Context, input StudyInput, panels []trackedPanel) (Report, error) {
	report := Report{
		StudyNumber: input.Number,
		Kind:        input.Kind,
		Panels:      []PanelResult{},
		Stopped:     []string{},
	}
	for _, panel := range panels {
		outcome := panel.Outcome
		if outcome.Status == Stopped {
			if input.Kind == "quick" {
				report.Stopped = append(report.Stopped, panel.Number)
				continue
			}
			outcome = Outcome{Status: Failed, Reason: "fieldwork stopped"}
		}
		report.Panels = append(report.Panels, PanelResult{PanelID: panel.PanelID, FieldworkNumber: panel.Number, Outcome: outcome})
	}
	err := studyState.Set(ctx, StudyState{Input: input, Status: Completed, Report: &report})
	return report, err
}

func studyStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 6 * time.Minute, HeartbeatTimeout: 6 * time.Minute}
}

func forPanels(panels []trackedPanel, operation func(*trackedPanel) error) error {
	var firstError error
	for batch := range slices.Chunk(panels, 32) {
		errs := make([]error, len(batch))
		var calls sync.WaitGroup
		for i := range batch {
			calls.Go(func() { errs[i] = operation(&batch[i]) })
		}
		calls.Wait()
		for _, err := range errs {
			if firstError == nil && err != nil {
				firstError = err
			}
		}
	}
	return firstError
}
