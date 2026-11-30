package budgetround

import (
	"context"
	"errors"
)

// TestFlags make the fake spreadsheet (and approval) service misbehave for one
// adjustment. They exist only for testing and are ignored by the real flow logic.
type TestFlags struct {
	FailCheck      bool `json:"failCheck,omitempty"`      // approval check errors on every attempt
	FailOpenDraft  bool `json:"failOpenDraft,omitempty"`  // opening the draft errors on every attempt
	ReportObsolete bool `json:"reportObsolete,omitempty"` // compute reports the adjustment obsolete
	FailSave       bool `json:"failSave,omitempty"`       // saving errors on every attempt
}

// Adjustment is one department head's requested change to the regional budget.
type Adjustment struct {
	Department  string    `json:"department"`
	AmountCents int64     `json:"amountCents"`
	Note        string    `json:"note,omitempty"`
	Flags       TestFlags `json:"flags,omitempty"`
}

// ComputeResult is the spreadsheet service's answer to a compute call.
type ComputeResult struct {
	Obsolete        bool
	NewBalanceCents int64
}

// ApprovalService is a department's approval service.
type ApprovalService interface {
	CheckAdjustment(ctx context.Context, adjustment Adjustment) (approved bool, err error)
}

// SpreadsheetService is the shared spreadsheet service.
type SpreadsheetService interface {
	OpenDraft(ctx context.Context, idempotencyKey string, adjustment Adjustment) (draftID string, err error)
	Compute(ctx context.Context, draftID string, adjustment Adjustment) (ComputeResult, error)
	Save(ctx context.Context, idempotencyKey string, draftID string, newBalanceCents int64, adjustment Adjustment) error
}

// ApprovalFunc and the Spreadsheet funcs adapt plain functions to the services.
type ApprovalFunc func(ctx context.Context, adjustment Adjustment) (bool, error)

func (f ApprovalFunc) CheckAdjustment(ctx context.Context, a Adjustment) (bool, error) {
	return f(ctx, a)
}

type SpreadsheetFuncs struct {
	OpenDraftFunc func(ctx context.Context, key string, a Adjustment) (string, error)
	ComputeFunc   func(ctx context.Context, draftID string, a Adjustment) (ComputeResult, error)
	SaveFunc      func(ctx context.Context, key, draftID string, newBalance int64, a Adjustment) error
}

func (s SpreadsheetFuncs) OpenDraft(ctx context.Context, key string, a Adjustment) (string, error) {
	return s.OpenDraftFunc(ctx, key, a)
}
func (s SpreadsheetFuncs) Compute(ctx context.Context, draftID string, a Adjustment) (ComputeResult, error) {
	return s.ComputeFunc(ctx, draftID, a)
}
func (s SpreadsheetFuncs) Save(ctx context.Context, key, draftID string, newBalance int64, a Adjustment) error {
	return s.SaveFunc(ctx, key, draftID, newBalance, a)
}

const fakeBaseBalanceCents = 1_000_000_00

// NewFakeApprovals returns an approval service with fixed results.
func NewFakeApprovals() ApprovalService {
	return ApprovalFunc(func(_ context.Context, a Adjustment) (bool, error) {
		if a.Flags.FailCheck {
			return false, errors.New("approval service unavailable")
		}
		return true, nil
	})
}

// NewFakeSpreadsheet returns a spreadsheet service with fixed results.
func NewFakeSpreadsheet() SpreadsheetService {
	return SpreadsheetFuncs{
		OpenDraftFunc: func(_ context.Context, _ string, a Adjustment) (string, error) {
			if a.Flags.FailOpenDraft {
				return "", errors.New("cannot open draft")
			}
			return "draft-" + a.Department, nil
		},
		ComputeFunc: func(_ context.Context, _ string, a Adjustment) (ComputeResult, error) {
			if a.Flags.ReportObsolete {
				return ComputeResult{Obsolete: true}, nil
			}
			return ComputeResult{NewBalanceCents: fakeBaseBalanceCents + a.AmountCents}, nil
		},
		SaveFunc: func(_ context.Context, _ string, _ string, _ int64, a Adjustment) error {
			if a.Flags.FailSave {
				return errors.New("cannot save sheet")
			}
			return nil
		},
	}
}
