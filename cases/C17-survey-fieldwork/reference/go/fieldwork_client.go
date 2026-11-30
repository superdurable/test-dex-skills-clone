package surveyfieldwork

import (
	"context"
	"errors"
	"fmt"

	"github.com/superdurable/dex/sdk-go/dex"
)

// errClaimedRunNotVisible means search does not show the run yet; the Step retries.
var errClaimedRunNotVisible = errors.New("surveyfieldwork: fieldwork run is not visible in search yet")

// startFieldworkRun starts one fieldwork run with its assignment key written at the start and
// the 30-day timeout. It returns the run ID, or the existing run when the Request ID matches its start.
func startFieldworkRun(
	ctx context.Context, client *dex.Client, fieldwork dex.Flow, request FieldworkRequest,
	requestID string, reuse dex.IDReusePolicy,
) (string, error) {
	key, err := FieldworkAssignmentKey(request)
	if err != nil {
		return "", err
	}
	assignment, err := dex.InitialAttribute(FieldworkAssignmentKeyAttribute, key)
	if err != nil {
		return "", err
	}
	timeout := FieldworkTimeout
	return client.StartFlow(ctx, fieldwork, request.FieldworkNumber, request, dex.StartFlowOptions{
		Timeout:        &timeout,
		IDReusePolicy:  reuse,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		Attributes:     []dex.InitialAttributeDef{assignment},
	})
}

// findFieldworkRun reads one specific run through search, which addresses a run by its run ID.
// DescribeFlow and GetAttributes read only the latest run of a Flow ID, so a later run of the
// same fieldwork number would hide the claimed one. It returns found as false while search does
// not show the run, and an error for any other failure.
func findFieldworkRun(ctx context.Context, client *dex.Client, fieldworkNumber, runID string) (dex.SearchFlowEntry, bool, error) {
	page, err := client.SearchFlows(ctx, fmt.Sprintf("RunId = '%s'", runID), 10, "")
	if err != nil {
		return dex.SearchFlowEntry{}, false, err
	}
	for _, entry := range page.Flows {
		if entry.RunID == runID && entry.FlowID == fieldworkNumber {
			return entry, true, nil
		}
	}
	return dex.SearchFlowEntry{}, false, nil
}

// reconcileFieldwork reads the claimed run of a fieldwork through search: its status and its
// indexed response count. It returns the record unchanged while that run runs or is not visible
// yet. A replacement run under the same number never changes the outcome. Any other failure
// returns an error so the Step retries.
func reconcileFieldwork(ctx context.Context, client *dex.Client, fieldworkNumber string, record FieldworkRecord) (FieldworkRecord, error) {
	entry, found, err := findFieldworkRun(ctx, client, fieldworkNumber, record.RunID)
	if err != nil || !found || entry.Status == dex.FlowRunning {
		return record, err
	}
	return terminalRecordFromEntry(entry, record)
}

// terminalRecordFromEntry returns the record with the terminal state of a run that search shows
// as ended, and the indexed response count when that run completed. It returns an error when
// the indexed count cannot be decoded.
func terminalRecordFromEntry(entry dex.SearchFlowEntry, record FieldworkRecord) (FieldworkRecord, error) {
	record.Status = entry.Status.String()
	if entry.Status != dex.FlowCompleted {
		// A report cached from a run that then failed or was stopped is not a result.
		record.ResponseCount = nil
		return record, nil
	}
	if record.ResponseCount != nil {
		return record, nil
	}
	if value, indexed := entry.IndexedAttributes[responseCountIndexKey]; indexed {
		var indexedCount int64
		if err := value.Decode(&indexedCount); err != nil {
			return FieldworkRecord{}, err
		}
		count := int(indexedCount)
		record.ResponseCount = &count
	}
	return record, nil
}

// claimExistingRun decides whether a study may track the latest run that another start created.
// It returns that run's ID only when its indexed assignment key equals the request's, and an
// empty ID otherwise. It returns an error for any other failure, including a run search does
// not show yet, so the Step retries.
func claimExistingRun(ctx context.Context, client *dex.Client, request FieldworkRequest) (string, error) {
	info, err := client.DescribeFlow(ctx, request.FieldworkNumber)
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if info.FlowType != fieldworkFlowType {
		return "", nil
	}
	entry, found, err := findFieldworkRun(ctx, client, request.FieldworkNumber, info.RunID)
	if err != nil {
		return "", err
	}
	if !found {
		return "", errClaimedRunNotVisible
	}
	want, err := FieldworkAssignmentKey(request)
	if err != nil {
		return "", err
	}
	value, indexed := entry.IndexedAttributes[assignmentKeyIndexKey]
	if !indexed {
		return "", nil
	}
	var key string
	if err := value.Decode(&key); err != nil {
		return "", err
	}
	if key != want {
		return "", nil
	}
	return info.RunID, nil
}

// classifyStopListRun reads the claimed run once through search by run ID and classifies it for
// the close from that one record. It returns ended as false while the run runs or search does
// not show it. For an ended run it returns a stopped-at-close record when the run's indexed stop
// source equals stopSource (this study stopped it), and otherwise the run's own terminal state.
// It returns an error for any other failure.
func classifyStopListRun(
	ctx context.Context, client *dex.Client, fieldworkNumber string, record FieldworkRecord, stopSource string,
) (FieldworkRecord, bool, error) {
	entry, found, err := findFieldworkRun(ctx, client, fieldworkNumber, record.RunID)
	if err != nil || !found || entry.Status == dex.FlowRunning {
		return record, false, err
	}
	if value, indexed := entry.IndexedAttributes[stopSourceIndexKey]; indexed {
		var source string
		if err := value.Decode(&source); err != nil {
			return FieldworkRecord{}, false, err
		}
		if source == stopSource {
			return stoppedAtCloseRecord(record), true, nil
		}
	}
	ended, err := terminalRecordFromEntry(entry, record)
	return ended, err == nil, err
}

// stoppedAtCloseRecord returns the outcome of a claimed run that this study stopped at its close.
func stoppedAtCloseRecord(record FieldworkRecord) FieldworkRecord {
	return FieldworkRecord{PanelID: record.PanelID, Status: FieldworkStoppedAtClose, RunID: record.RunID}
}

// stopFieldworkRun asks the claimed run to end through its own Steps. StopFlow addresses only
// the latest run of a Flow ID, so the fieldwork's own RPC checks the run ID instead. It returns
// true when that run stopped, and false when it had already ended (another run ignores the
// request, and a closed or closing run cannot take it).
func stopFieldworkRun(ctx context.Context, client *dex.Client, fieldworkNumber, runID, stopSource, reason string) (bool, error) {
	var stopped bool
	requestID := stopSource
	err := client.InvokeRPCWithOptions(ctx, fieldworkNumber, (&FieldworkFlow{}).StopFieldworkRun,
		StopFieldworkRequest{RunID: runID, Reason: reason, StopSource: stopSource}, &stopped,
		dex.RPCInvokeOptions{RequestID: &requestID})
	var notActive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	var closing *dex.FlowClosingError
	if errors.As(err, &notActive) || errors.As(err, &notFound) || errors.As(err, &closing) {
		return false, nil
	}
	return stopped, err
}
