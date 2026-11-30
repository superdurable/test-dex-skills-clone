package claims

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const managerWindow = 72 * time.Hour
const autoApproveLimit USD = 50_000

type Status string

const (
	AwaitingManager  Status = "awaiting_manager"
	AwaitingDirector Status = "awaiting_finance_director"
	Approved         Status = "approved"
	Rejected         Status = "rejected"
	Paid             Status = "paid"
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

var (
	claimNumberPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$`)
	dollarPattern      = regexp.MustCompile(`^[0-9]+(\.[0-9]{1,2})?$`)
)

func ValidClaimNumber(number string) bool { return claimNumberPattern.MatchString(number) }

func FlowID(number string) string { return "expense-claim-" + number }

// USD stores exact cents and crosses the JSON boundary as a dollar amount.
type USD int64

func (amount *USD) UnmarshalJSON(data []byte) error {
	if !dollarPattern.Match(data) {
		return errors.New("amount_usd must be a dollar number with at most two decimal places")
	}
	dollars, cents, _ := strings.Cut(string(data), ".")
	cents += strings.Repeat("0", 2-len(cents))
	total, err := strconv.ParseInt(dollars+cents, 10, 64)
	if err != nil {
		return errors.New("amount_usd is out of range")
	}
	*amount = USD(total)
	return nil
}

func (amount USD) MarshalJSON() ([]byte, error) {
	if amount < 0 {
		return nil, errors.New("amount_usd cannot be negative")
	}
	return fmt.Appendf(nil, "%d.%02d", amount/100, amount%100), nil
}

type Claim struct {
	Number      string `json:"claim_number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountUSD   USD    `json:"amount_usd"`
	Description string `json:"description"`
}

func (claim Claim) Validate() error {
	switch {
	case !ValidClaimNumber(claim.Number):
		return errors.New("invalid claim_number")
	case strings.TrimSpace(claim.Employee) == "", strings.TrimSpace(claim.Manager) == "":
		return errors.New("employee and manager are required")
	case claim.Employee == claim.Manager:
		return errors.New("employee and manager must have distinct IDs")
	case claim.AmountUSD <= 0:
		return errors.New("amount_usd must be positive")
	case strings.TrimSpace(claim.Description) == "":
		return errors.New("description is required")
	}
	return nil
}

type Decision struct {
	Role    Role    `json:"role"`
	Outcome Outcome `json:"decision"`
	Comment string  `json:"comment,omitempty"`
}

func (decision Decision) Validate() error {
	switch {
	case decision.Role != Manager && decision.Role != FinanceDirector:
		return errors.New("role must be manager or finance_director")
	case decision.Outcome != Approve && decision.Outcome != Reject:
		return errors.New("decision must be approve or reject")
	}
	return nil
}

type claimRecord struct {
	Claim
	Director string `json:"finance_director"`
}

func (claim claimRecord) canRead(actor string) bool {
	return actor == claim.Employee || actor == claim.Manager || actor == claim.Director
}

type reviewRecord struct {
	Status   Status     `json:"status"`
	Deadline *time.Time `json:"manager_deadline,omitempty"`
	Decision *Decision  `json:"decision,omitempty"`
}

func initialReview(claim Claim, submittedAt time.Time) reviewRecord {
	if claim.AmountUSD <= autoApproveLimit {
		return reviewRecord{Status: Approved}
	}
	deadline := submittedAt.Add(managerWindow)
	return reviewRecord{Status: AwaitingManager, Deadline: &deadline}
}

// The clock check enforces the cutoff even if delivery of the Timer is late.
func (review reviewRecord) statusAt(now time.Time) Status {
	if review.Status == AwaitingManager && !now.Before(*review.Deadline) {
		return AwaitingDirector
	}
	return review.Status
}

type State struct {
	Claim
	Status           Status     `json:"status"`
	AwaitingRole     Role       `json:"awaiting_role,omitempty"`
	AwaitingActor    string     `json:"awaiting_actor,omitempty"`
	ManagerDeadline  *time.Time `json:"manager_deadline,omitempty"`
	Decision         *Decision  `json:"decision,omitempty"`
	PayrollPaymentNo string     `json:"payroll_payment_number,omitempty"`
}

type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

type decisionRequest struct {
	Actor string `json:"actor"`
	Decision
}
