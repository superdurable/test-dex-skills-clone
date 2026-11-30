package budget

import (
	"context"
	"errors"
	"fmt"
	"sync"
)

// FakeApprovalService approves every adjustment.
type FakeApprovalService struct{}

func (FakeApprovalService) CheckAdjustment(context.Context, Adjustment) (Approval, error) {
	return Approval{Approved: true}, nil
}

// FakeSpreadsheetService returns fixed results. The adjustment's test flags
// make it fail to open the draft, report obsolete, or fail the save. It also
// records the largest number of drafts open at once, so tests can prove the
// "one at a time" rule.
type FakeSpreadsheetService struct {
	mu          sync.Mutex
	open        map[string]bool
	maxOpen     int
	savedSheets []RevisedSheet
}

func NewFakeSpreadsheetService() *FakeSpreadsheetService {
	return &FakeSpreadsheetService{open: map[string]bool{}}
}

func (s *FakeSpreadsheetService) OpenDraft(_ context.Context, key string, a Adjustment) (string, error) {
	if a.FailOpenDraft {
		return "", errors.New("spreadsheet service could not open a draft")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	draft := "draft-" + key
	s.open[draft] = true
	if len(s.open) > s.maxOpen {
		s.maxOpen = len(s.open)
	}
	return draft, nil
}

func (s *FakeSpreadsheetService) Compute(_ context.Context, _ string, draftID string, a Adjustment) (RevisedSheet, error) {
	if a.Obsolete {
		s.close(draftID) // an obsolete adjustment saves nothing; its draft is discarded
		return RevisedSheet{}, fmt.Errorf("compute %s: %w", a.Department, ErrAdjustmentObsolete)
	}
	return RevisedSheet{Balance: 1_000_000 + a.Amount}, nil
}

func (s *FakeSpreadsheetService) Save(_ context.Context, _ string, draftID string, sheet RevisedSheet, a Adjustment) error {
	if a.FailSave {
		s.close(draftID) // the failed adjustment's draft is abandoned
		return errors.New("spreadsheet service could not save the sheet")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.open[draftID] {
		return fmt.Errorf("unknown draft %s", draftID)
	}
	delete(s.open, draftID)
	s.savedSheets = append(s.savedSheets, sheet)
	return nil
}

func (s *FakeSpreadsheetService) close(draftID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.open, draftID)
}

// MaxConcurrentDrafts is the most drafts that were ever open at once.
func (s *FakeSpreadsheetService) MaxConcurrentDrafts() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.maxOpen
}
