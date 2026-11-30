package surveyfieldwork

import (
	"fmt"
	"strings"
)

// PanelService reports how many respondents of a panel answered the questionnaire.
type PanelService interface {
	CollectResponseCount(request FieldworkRequest) (int, error)
}

// FakePanelService returns fixed response counts.
type FakePanelService struct{}

// CollectResponseCount returns the panel's response count; a panel ID ending in "-closed" fails.
func (FakePanelService) CollectResponseCount(request FieldworkRequest) (int, error) {
	if strings.HasSuffix(request.PanelID, "-closed") {
		return 0, fmt.Errorf("panel %s is closed", request.PanelID)
	}
	return 120 + len(request.PanelID)%7*10, nil
}
