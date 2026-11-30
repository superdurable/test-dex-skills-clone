package expense

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

type Payroll struct {
	endpoint string
	client   *http.Client
}

func NewPayroll(baseURL string) (*Payroll, error) {
	base, err := url.Parse(baseURL)
	if err != nil || base.Hostname() == "" || (base.Scheme != "http" && base.Scheme != "https") ||
		base.RawQuery != "" || base.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Payroll{
		endpoint: base.JoinPath("payroll", "payments").String(),
		client: &http.Client{
			Timeout: 10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (payroll *Payroll) pay(ctx context.Context, claim Claim, reference string) (string, error) {
	body, err := json.Marshal(struct {
		Reference string `json:"reference"`
		Claim     string `json:"claim_number"`
		Employee  string `json:"employee"`
		Amount    USD    `json:"amount_usd"`
	}{Reference: reference, Claim: claim.Number, Employee: claim.Employee, Amount: claim.Amount})
	if err != nil {
		return "", err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, payroll.endpoint, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := payroll.client.Do(request)
	if err != nil {
		return "", fmt.Errorf("call payroll: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("payroll returned HTTP %d", response.StatusCode)
	}

	var receipt struct {
		PaymentNumber string `json:"payment_number"`
		Reference     string `json:"reference"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&receipt); err != nil {
		return "", fmt.Errorf("decode payroll receipt: %w", err)
	}
	if receipt.PaymentNumber == "" || receipt.Reference != reference {
		return "", fmt.Errorf("payroll returned an invalid receipt")
	}
	return receipt.PaymentNumber, nil
}
