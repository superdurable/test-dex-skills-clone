package budgetrevision

import (
	"context"
	"errors"
	"os"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// BudgetRevisionController starts revision rounds and reads their reports.
type BudgetRevisionController struct {
	client *dex.Client
	flow   *BudgetRevisionFlow
}

// NewBudgetRevisionController returns a controller over an existing Client.
func NewBudgetRevisionController(client *dex.Client, flow *BudgetRevisionFlow) *BudgetRevisionController {
	return &BudgetRevisionController{client: client, flow: flow}
}

// RoundFlowID returns the Flow ID of one revision round.
func RoundFlowID(roundID string) string {
	return "budget-revision-" + roundID
}

// StartRound starts one run per round; starting the same round again starts nothing new.
func (controller *BudgetRevisionController) StartRound(ctx context.Context, round RevisionRound) (string, error) {
	flowID := RoundFlowID(round.RoundID)
	_, err := controller.client.StartFlow(ctx, controller.flow, flowID, round, dex.StartFlowOptions{})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if err != nil && !errors.As(err, &alreadyStarted) {
		return "", err
	}
	return flowID, nil
}

// ReadReport waits for the round to finish and returns its report.
func (controller *BudgetRevisionController) ReadReport(ctx context.Context, roundID string) (RevisionReport, error) {
	result, err := controller.client.WaitForFlow(ctx, RoundFlowID(roundID), dex.WaitForFlowOptions{})
	if err != nil {
		return RevisionReport{}, err
	}
	var report RevisionReport
	if err := result.DecodeSingleOutput(&report); err != nil {
		return RevisionReport{}, err
	}
	return report, nil
}

// OpenBudgetRevisionController builds the Flow, its Registry, a blob cache, and a Client.
func OpenBudgetRevisionController() (*BudgetRevisionController, func() error, error) {
	flow := NewBudgetRevisionFlow(FakeApprovalService{}, FakeSpreadsheetService{})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, nil, err
	}
	directory := ".dex-blob-cache/budget-revision"
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: directory, MaxBytes: 1 << 28})
	if err != nil {
		return nil, nil, err
	}
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, nil, errors.Join(err, cache.Close())
	}
	closeAll := func() error { return errors.Join(client.Close(), cache.Close()) }
	return NewBudgetRevisionController(client, flow), closeAll, nil
}
