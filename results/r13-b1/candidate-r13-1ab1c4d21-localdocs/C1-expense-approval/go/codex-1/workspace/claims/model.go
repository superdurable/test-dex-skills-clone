package claims

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const managerWindow = 72 * time.Hour

// USD stores cents while encoding a JSON number in dollars.
type USD int64

func (amount *USD) UnmarshalJSON(data []byte) error {
	invalid := errors.New("amount_usd must be a positive dollar amount in whole cents")
	whole, fraction, _ := strings.Cut(string(data), ".")
	if whole == "" || len(fraction) > 2 || strings.Trim(whole+fraction, "0123456789") != "" {
		return invalid
	}
	cents, err := strconv.ParseInt(whole+fraction+strings.Repeat("0", 2-len(fraction)), 10, 64)
	if err != nil || cents <= 0 {
		return invalid
	}
	*amount = USD(cents)
	return nil
}

func (amount USD) MarshalJSON() ([]byte, error) {
	if amount <= 0 {
		return nil, errors.New("amount_usd must be positive")
	}
	return fmt.Appendf(nil, "%d.%02d", amount/100, amount%100), nil
}

type Claim struct {
	Number      string `json:"claim_number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	Amount      USD    `json:"amount_usd"`
	Description string `json:"description"`
}

func (c Claim) Validate() error {
	if !ValidIdentity(c.Number) || !ValidIdentity(c.Employee) || !ValidIdentity(c.Manager) {
		return errors.New("claim_number, employee, and manager must be nonempty and have no surrounding whitespace")
	}
	if c.Amount <= 0 || strings.TrimSpace(c.Description) == "" {
		return errors.New("a positive amount_usd and a description are required")
	}
	return nil
}

func ValidIdentity(value string) bool {
	return value != "" && value == strings.TrimSpace(value) && !strings.ContainsAny(value, "\r\n\x00")
}

type Status string

const (
	AwaitingManager Status = "awaiting_manager"
	AwaitingFinance Status = "awaiting_finance_director"
	Approved        Status = "approved"
	Rejected        Status = "rejected"
	Paid            Status = "paid"
)

type Role string

const (
	Manager         Role = "manager"
	FinanceDirector Role = "finance_director"
)

type Outcome string

const (
	Approve Outcome = "approve"
	Reject  Outcome = "reject"
)

type Decision struct {
	Role    Role    `json:"role"`
	Outcome Outcome `json:"outcome"`
	Comment string  `json:"comment,omitempty"`
}

func (d Decision) Validate() error {
	if d.Role != Manager && d.Role != FinanceDirector {
		return errors.New("role must be manager or finance_director")
	}
	if d.Outcome != Approve && d.Outcome != Reject {
		return errors.New("outcome must be approve or reject")
	}
	return nil
}

type DecisionRequest struct {
	Decision
	Actor string `json:"actor"`
}

type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
	Status   Status `json:"status,omitempty"`
}

type State struct {
	Claim
	Status          Status           `json:"status"`
	FinanceDirector string           `json:"finance_director"`
	ManagerDeadline *time.Time       `json:"manager_deadline,omitempty"`
	Decision        *DecisionRequest `json:"decision,omitempty"`
	PaymentNumber   string           `json:"payment_number,omitempty"`
}

func initialState(claim Claim, director string, now time.Time) State {
	state := State{Claim: claim, FinanceDirector: director, Status: Approved}
	if claim.Amount > 50_000 {
		deadline := now.UTC().Add(managerWindow)
		state.Status = AwaitingManager
		state.ManagerDeadline = &deadline
	}
	return state
}

// At gives readers and decision handlers the same cutoff even if the timer's
// Execute is still queued.
func (s State) At(now time.Time) State {
	if s.Status == AwaitingManager && !now.Before(*s.ManagerDeadline) {
		s.Status = AwaitingFinance
	}
	return s
}

func (s State) CanRead(actor string) bool {
	return actor == s.Employee || actor == s.Manager || actor == s.FinanceDirector
}

func (s State) Assignee(role Role) string {
	switch role {
	case Manager:
		return s.Manager
	case FinanceDirector:
		return s.FinanceDirector
	default:
		return ""
	}
}

func (s State) pendingRole() Role {
	switch s.Status {
	case AwaitingManager:
		return Manager
	case AwaitingFinance:
		return FinanceDirector
	default:
		return ""
	}
}

func FlowID(claimNumber string) string {
	return fmt.Sprintf("expense-%x", sha256.Sum256([]byte(claimNumber)))
}
