package budget

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
)

// Two active Steps are reserved for the spreadsheet consumer and the report.
const MaxDepartments = 998

var quarterPattern = regexp.MustCompile(`^[0-9]{4}-Q[1-4]$`)

func FlowID(quarter string) (string, error) {
	if !quarterPattern.MatchString(quarter) {
		return "", errors.New("quarter must have the form YYYY-Q1 through YYYY-Q4")
	}
	return "regional-budget-" + quarter, nil
}

type Adjustment struct {
	Department string      `json:"department"`
	AmountUSD  json.Number `json:"amount_usd"`
}

type Round struct {
	Quarter     string       `json:"quarter"`
	Adjustments []Adjustment `json:"adjustments"`
}

func (round Round) Validate() error {
	if _, err := FlowID(round.Quarter); err != nil {
		return err
	}
	if round.Adjustments == nil {
		return errors.New("adjustments must be a JSON array")
	}
	if len(round.Adjustments) > MaxDepartments {
		return fmt.Errorf("a round supports up to %d departments", MaxDepartments)
	}
	seen := make(map[string]bool, len(round.Adjustments))
	for index, adjustment := range round.Adjustments {
		department := adjustment.Department
		if department == "" || strings.TrimSpace(department) != department {
			return fmt.Errorf("adjustment %d must have a department without surrounding whitespace", index+1)
		}
		if seen[department] {
			return fmt.Errorf("duplicate department %q", department)
		}
		seen[department] = true

		amount, err := adjustment.AmountUSD.Float64()
		if err != nil || math.IsNaN(amount) || math.IsInf(amount, 0) {
			return fmt.Errorf("department %q must have a finite numeric amount_usd", department)
		}
	}
	return nil
}

type DepartmentState struct {
	Adjustment
	Status     string     `json:"status"`
	Stage      string     `json:"stage"`
	StartedAt  *time.Time `json:"started_applying_at"`
	FinishedAt *time.Time `json:"finished_applying_at"`
	DecidedAt  *time.Time `json:"decided_at,omitempty"`
	Reason     string     `json:"reason,omitempty"`
}

type Report struct {
	Quarter     string            `json:"quarter"`
	CompletedAt time.Time         `json:"completed_at"`
	Departments []DepartmentState `json:"departments"`
}

const (
	stageApproval = "approval"
	stageOpen     = "open_draft"
	stageCompute  = "compute_figures"
	stageSave     = "save_sheet"
)

// Use ordinals for map instances so department names remain opaque provider identifiers.
type DepartmentWork struct {
	Index int             `json:"index"`
	State DepartmentState `json:"state"`
}
