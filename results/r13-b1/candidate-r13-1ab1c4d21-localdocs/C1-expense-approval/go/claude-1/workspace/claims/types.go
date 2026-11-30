// Package claims implements the expense claim reimbursement process on Dex.
package claims

// AutoApprovalLimitUSD: claims at or below this amount are approved automatically.
const AutoApprovalLimitUSD = 500.0

// Claim statuses visible to employees, managers and the finance director.
const (
	StatusSubmitted       = "submitted"
	StatusAwaitingManager = "awaiting_manager"
	StatusAwaitingFinance = "awaiting_finance_director"
	StatusApproved        = "approved" // approved, payment not yet made
	StatusRejected        = "rejected"
	StatusPaid            = "paid"
)

// Decision sources.
const (
	SourceManager         = "manager"
	SourceFinanceDirector = "finance_director"
	SourceSystem          = "system"
)

// ClaimInput is the start input of a claim.
type ClaimInput struct {
	ClaimNumber string  `json:"claim_number"`
	Employee    string  `json:"employee"`
	Manager     string  `json:"manager"`
	AmountUSD   float64 `json:"amount_usd"`
	Description string  `json:"description"`
}

// DecisionRecord is the decision that counted for a claim.
type DecisionRecord struct {
	Source   string `json:"source"` // manager, finance_director or system (automatic)
	Decider  string `json:"decider"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
}

// ClaimView is the current, readable state of a claim.
type ClaimView struct {
	Claim  ClaimInput `json:"claim"`
	Status string     `json:"status"`
	// AwaitingDecider is "manager" or "finance_director" while a decision is needed.
	AwaitingDecider string          `json:"awaiting_decider,omitempty"`
	Decision        *DecisionRecord `json:"decision,omitempty"`
	PaymentNumber   string          `json:"payment_number,omitempty"`
}

// DecisionInput is one approve/reject attempt.
type DecisionInput struct {
	Source   string `json:"source"` // manager or finance_director
	Decider  string `json:"decider"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
}

// DecisionOutput tells the caller whether its decision counted.
type DecisionOutput struct {
	Accepted bool      `json:"accepted"`
	Reason   string    `json:"reason,omitempty"`
	State    ClaimView `json:"state"`
}
