package studies

import (
	"context"
	"strings"
)

// FieldworkProgress is what the panel service reports for one fieldwork.
type FieldworkProgress struct {
	State     string // "running", "completed" or "failed"
	Responses int
	Reason    string
}

// PanelService is the external panel service. Calls are idempotent per key.
type PanelService interface {
	StartFieldwork(ctx context.Context, panelID, questionnaire, key string) error
	GetFieldworkProgress(ctx context.Context, panelID, key string) (FieldworkProgress, error)
	// StopFieldwork stops fieldwork so that it no longer pays respondents.
	StopFieldwork(ctx context.Context, panelID, key string) error
}

// FixedPanelService replaces the real panel service with fixed results:
// a panel ID starting "slow-" never finishes, one starting "bad-" fails, any other
// panel completes with 120 responses.
type FixedPanelService struct{}

func (FixedPanelService) StartFieldwork(context.Context, string, string, string) error { return nil }

func (FixedPanelService) GetFieldworkProgress(_ context.Context, panelID, _ string) (FieldworkProgress, error) {
	switch {
	case strings.HasPrefix(panelID, "slow-"):
		return FieldworkProgress{State: "running"}, nil
	case strings.HasPrefix(panelID, "bad-"):
		return FieldworkProgress{State: "failed", Reason: "panel closed the survey"}, nil
	}
	return FieldworkProgress{State: "completed", Responses: 120}, nil
}

func (FixedPanelService) StopFieldwork(context.Context, string, string) error { return nil }
