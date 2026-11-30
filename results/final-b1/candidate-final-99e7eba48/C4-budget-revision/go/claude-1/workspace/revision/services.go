package revision

import (
	"context"
	"errors"
	"fmt"
)

// Flags make the fake spreadsheet service misbehave for one adjustment. They exist for testing only.
type Flags struct {
	FailOpenDraft  bool `json:"failOpenDraft,omitempty"`
	ReportObsolete bool `json:"reportObsolete,omitempty"`
	FailSave       bool `json:"failSave,omitempty"`
}

// Adjustment is one department head's requested change to the regional budget balance.
type Adjustment struct {
	Department  string `json:"department"`
	Description string `json:"description,omitempty"`
	AmountCents int64  `json:"amountCents"`
	Flags       Flags  `json:"flags,omitempty"`
}

// ApprovalService is the external approval check. A check can take hours.
type ApprovalService interface {
	// CheckAdjustment returns true when the department's adjustment is approved.
	CheckAdjustment(ctx context.Context, adjustment Adjustment, idempotencyKey string) (bool, error)
}

// ComputeResult is what the spreadsheet service returns from a compute call.
type ComputeResult struct {
	Revised    string `json:"revised"`
	IsObsolete bool   `json:"isObsolete"`
}

// SpreadsheetService is the shared budget spreadsheet.
type SpreadsheetService interface {
	OpenDraft(ctx context.Context, adjustment Adjustment, idempotencyKey string) (draftID string, err error)
	ComputeRevision(ctx context.Context, draftID string, adjustment Adjustment, idempotencyKey string) (ComputeResult, error)
	SaveRevision(ctx context.Context, draftID string, revised string, adjustment Adjustment, idempotencyKey string) error
}

// FakeApprovalService approves everything with a fixed result.
type FakeApprovalService struct{}

func (FakeApprovalService) CheckAdjustment(context.Context, Adjustment, string) (bool, error) {
	return true, nil
}

// FakeSpreadsheetService returns fixed results, driven only by the adjustment's flags.
type FakeSpreadsheetService struct{}

func (FakeSpreadsheetService) OpenDraft(_ context.Context, adjustment Adjustment, key string) (string, error) {
	if adjustment.Flags.FailOpenDraft {
		return "", errors.New("spreadsheet service could not open a draft")
	}
	return "draft-" + key, nil
}

func (FakeSpreadsheetService) ComputeRevision(_ context.Context, draftID string, adjustment Adjustment, _ string) (ComputeResult, error) {
	if adjustment.Flags.ReportObsolete {
		return ComputeResult{IsObsolete: true}, nil
	}
	return ComputeResult{Revised: fmt.Sprintf("%s revised by %d cents", draftID, adjustment.AmountCents)}, nil
}

func (FakeSpreadsheetService) SaveRevision(_ context.Context, _ string, _ string, adjustment Adjustment, _ string) error {
	if adjustment.Flags.FailSave {
		return errors.New("spreadsheet service could not save the revised sheet")
	}
	return nil
}
