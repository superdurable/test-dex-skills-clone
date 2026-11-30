package parkingrevenuesync

import (
	"context"
	"errors"
	"os"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// ParkingRevenueSyncController starts agreements, sends operator actions, and reads their status.
type ParkingRevenueSyncController struct {
	client *dex.Client
	flow   *ParkingRevenueSyncFlow
}

// NewParkingRevenueSyncController returns a controller over an existing Client.
func NewParkingRevenueSyncController(client *dex.Client, flow *ParkingRevenueSyncFlow) *ParkingRevenueSyncController {
	return &ParkingRevenueSyncController{client: client, flow: flow}
}

// AgreementFlowID returns the Flow ID of one sync agreement.
func AgreementFlowID(agreementID string) string {
	return "parking-sync-" + agreementID
}

// StartAgreement starts one run per agreement; starting the same agreement again starts nothing new.
func (controller *ParkingRevenueSyncController) StartAgreement(ctx context.Context, agreement SyncAgreement) (string, error) {
	flowID := AgreementFlowID(agreement.AgreementID)
	_, err := controller.client.StartFlow(ctx, controller.flow, flowID, agreement, dex.StartFlowOptions{})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if err != nil && !errors.As(err, &alreadyStarted) {
		return "", err
	}
	return flowID, nil
}

// ExportNow asks for the next export right away.
func (controller *ParkingRevenueSyncController) ExportNow(ctx context.Context, agreementID string) error {
	return controller.client.InvokeRPC(ctx, AgreementFlowID(agreementID), controller.flow.ExportNow, nil, nil)
}

// SkipNextExport skips the next export.
func (controller *ParkingRevenueSyncController) SkipNextExport(ctx context.Context, agreementID string) error {
	return controller.client.InvokeRPC(ctx, AgreementFlowID(agreementID), controller.flow.SkipNextExport, nil, nil)
}

// RetryFailedExport retries one failed export; it returns false when that export waits for no decision.
func (controller *ParkingRevenueSyncController) RetryFailedExport(ctx context.Context, agreementID string, exportNumber int) (bool, error) {
	var accepted bool
	err := controller.client.InvokeRPCWithOptions(
		ctx, AgreementFlowID(agreementID), controller.flow.RetryFailedExport, exportNumber, &accepted,
		FailedExportDecisionOptions(exportNumber),
	)
	return accepted, err
}

// SkipFailedExport skips one failed export; it returns false when that export waits for no decision.
func (controller *ParkingRevenueSyncController) SkipFailedExport(ctx context.Context, agreementID string, exportNumber int) (bool, error) {
	var accepted bool
	err := controller.client.InvokeRPCWithOptions(
		ctx, AgreementFlowID(agreementID), controller.flow.SkipFailedExport, exportNumber, &accepted,
		FailedExportDecisionOptions(exportNumber),
	)
	return accepted, err
}

// ReadSyncStatus reads the done count and the failed exports waiting for a decision.
func (controller *ParkingRevenueSyncController) ReadSyncStatus(ctx context.Context, agreementID string) (SyncStatus, error) {
	var status SyncStatus
	err := controller.client.InvokeRPC(ctx, AgreementFlowID(agreementID), controller.flow.GetSyncStatus, nil, &status)
	return status, err
}

// RunParkingRevenueSyncDemo starts an agreement, sends every operator action, and reads the status.
func RunParkingRevenueSyncDemo(ctx context.Context, controller *ParkingRevenueSyncController) (SyncStatus, error) {
	agreementID := "city-meters-2027"
	if _, err := controller.StartAgreement(ctx, SyncAgreement{AgreementID: agreementID, ExportCount: 360}); err != nil {
		return SyncStatus{}, err
	}
	if err := controller.ExportNow(ctx, agreementID); err != nil {
		return SyncStatus{}, err
	}
	if err := controller.SkipNextExport(ctx, agreementID); err != nil {
		return SyncStatus{}, err
	}
	if _, err := controller.RetryFailedExport(ctx, agreementID, 12); err != nil {
		return SyncStatus{}, err
	}
	if _, err := controller.SkipFailedExport(ctx, agreementID, 15); err != nil {
		return SyncStatus{}, err
	}
	return controller.ReadSyncStatus(ctx, agreementID)
}

// OpenParkingRevenueSyncController builds the Flow, its Registry, a blob cache, and a Client.
func OpenParkingRevenueSyncController() (*ParkingRevenueSyncController, func() error, error) {
	flow := NewParkingRevenueSyncFlow(FakeParkingMeterService{}, FakeTreasuryLedger{})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, nil, err
	}
	directory := ".dex-blob-cache/parking-revenue-sync"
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
	return NewParkingRevenueSyncController(client, flow), closeAll, nil
}
