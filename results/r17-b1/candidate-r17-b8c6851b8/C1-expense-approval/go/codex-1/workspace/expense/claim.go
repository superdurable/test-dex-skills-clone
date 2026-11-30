package expense

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

// USD holds an exact number of cents and uses decimal dollars in JSON.
type USD int64

func (amount USD) MarshalJSON() ([]byte, error) {
	return fmt.Appendf(nil, "%d.%02d", amount/100, amount%100), nil
}

func (amount *USD) UnmarshalJSON(raw []byte) error {
	invalid := errors.New("amount_usd must be a positive decimal number with at most two fractional digits")
	var number json.Number
	if len(raw) == 0 || raw[0] < '0' || raw[0] > '9' || json.Unmarshal(raw, &number) != nil {
		return invalid
	}
	dollars, fraction, _ := strings.Cut(number.String(), ".")
	if len(fraction) > 2 {
		return invalid
	}
	whole, err := strconv.ParseInt(dollars, 10, 64)
	if err != nil || whole > math.MaxInt64/100 {
		return invalid
	}
	cents, err := strconv.ParseInt((fraction + "00")[:2], 10, 64)
	if err != nil || cents > math.MaxInt64-whole*100 || whole*100+cents == 0 {
		return invalid
	}
	*amount = USD(whole*100 + cents)
	return nil
}

type Claim struct {
	Number      string `json:"claim_number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	Amount      USD    `json:"amount_usd"`
	Description string `json:"description"`
}

func (claim Claim) Validate() error {
	if strings.TrimSpace(claim.Number) == "" || strings.TrimSpace(claim.Employee) == "" ||
		strings.TrimSpace(claim.Manager) == "" || strings.TrimSpace(claim.Description) == "" {
		return errors.New("claim_number, employee, manager, and description are required")
	}
	if claim.Amount <= 0 {
		return errors.New("amount_usd must be positive")
	}
	return nil
}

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

func (decision Decision) Validate() error {
	if decision.Role != Manager && decision.Role != FinanceDirector {
		return errors.New("role must be manager or finance_director")
	}
	if decision.Outcome != Approve && decision.Outcome != Reject {
		return errors.New("outcome must be approve or reject")
	}
	return nil
}

type RecordedDecision struct {
	Decision
	Actor     string    `json:"actor"`
	DecidedAt time.Time `json:"decided_at"`
}

type Status string

const (
	AwaitingManager  Status = "awaiting_manager"
	AwaitingDirector Status = "awaiting_finance_director"
	Approved         Status = "approved"
	Rejected         Status = "rejected"
	Paid             Status = "paid"

	managerWindow    = 72 * time.Hour
	autoApproveLimit = USD(50_000)
)

type Review struct {
	Claim
	FinanceDirectorID string            `json:"finance_director"`
	Status            Status            `json:"status"`
	ManagerDeadline   *time.Time        `json:"manager_deadline,omitempty"`
	Decision          *RecordedDecision `json:"decision,omitempty"`
}

type ClaimState struct {
	Review
	PendingRole   Role   `json:"pending_role,omitempty"`
	PendingActor  string `json:"pending_actor,omitempty"`
	PaymentNumber string `json:"payment_number,omitempty"`
}

func newReview(claim Claim, director string, now time.Time) Review {
	review := Review{Claim: claim, FinanceDirectorID: director, Status: Approved}
	if claim.Amount > autoApproveLimit {
		deadline := now.Add(managerWindow)
		review.ManagerDeadline = &deadline
		review.Status = AwaitingManager
	}
	return review
}

func (review Review) statusAt(now time.Time) Status {
	if review.Status == AwaitingManager && !now.Before(*review.ManagerDeadline) {
		return AwaitingDirector
	}
	return review.Status
}

func (review Review) view(now time.Time, payment string) ClaimState {
	view := ClaimState{Review: review, PaymentNumber: payment}
	view.Status = review.statusAt(now)
	switch view.Status {
	case AwaitingManager:
		view.PendingRole, view.PendingActor = Manager, review.Manager
	case AwaitingDirector:
		view.PendingRole, view.PendingActor = FinanceDirector, review.FinanceDirectorID
	case Approved:
		if payment != "" {
			view.Status = Paid
		}
	}
	return view
}

func (review Review) canRead(actor string) bool {
	return actor == review.Employee || actor == review.Manager || actor == review.FinanceDirectorID
}

func FlowID(number string) string {
	return fmt.Sprintf("expense-%x", sha256.Sum256([]byte(number)))
}
