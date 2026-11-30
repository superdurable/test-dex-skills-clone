package budgetrevision

import (
	"errors"
	"fmt"
)

// BudgetAdjustment is one department head's change; the flags make the fakes fail for tests.
type BudgetAdjustment struct {
	Department    string  `json:"department"`
	AmountUSD     float64 `json:"amountUsd"`
	FailOpenDraft bool    `json:"failOpenDraft"`
	Obsolete      bool    `json:"obsolete"`
	FailSave      bool    `json:"failSave"`
}

var (
	errOpenDraft = errors.New("could not open a revision draft")
	errSaveSheet = errors.New("could not save the revised sheet")
)

// FakeApprovalService checks adjustments; every check passes.
type FakeApprovalService struct{}

// CheckAdjustment checks one department's adjustment.
func (FakeApprovalService) CheckAdjustment(adjustment BudgetAdjustment) error {
	fmt.Printf("approval check passed for %s\n", adjustment.Department)
	return nil
}

// FakeSpreadsheetService returns fixed results.
type FakeSpreadsheetService struct{}

// OpenRevisionDraft opens a draft of the shared budget sheet.
func (FakeSpreadsheetService) OpenRevisionDraft(adjustment BudgetAdjustment) (string, error) {
	if adjustment.FailOpenDraft {
		return "", fmt.Errorf("%w for %s", errOpenDraft, adjustment.Department)
	}
	return "draft-" + adjustment.Department, nil
}

// ComputeRevisedFigures returns the revised total and whether the adjustment is obsolete.
func (FakeSpreadsheetService) ComputeRevisedFigures(adjustment BudgetAdjustment) (float64, bool) {
	if adjustment.Obsolete {
		return 0, true
	}
	return 1_000_000 + adjustment.AmountUSD, false
}

// SaveRevisedSheet saves the revised sheet.
func (FakeSpreadsheetService) SaveRevisedSheet(adjustment BudgetAdjustment) error {
	if adjustment.FailSave {
		return fmt.Errorf("%w for %s", errSaveSheet, adjustment.Department)
	}
	return nil
}
