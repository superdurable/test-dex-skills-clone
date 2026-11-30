package claims

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Payroll struct {
	endpoint string
	client   *http.Client
}

func NewPayroll(baseURL string) (*Payroll, error) {
	base, err := url.Parse(baseURL)
	if err != nil || base.Host == "" || (base.Scheme != "http" && base.Scheme != "https") ||
		base.RawQuery != "" || base.Fragment != "" {
		return nil, errors.New("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS base URL")
	}
	return &Payroll{
		endpoint: strings.TrimRight(base.String(), "/") + "/payroll/payments",
		client: &http.Client{
			Timeout: 10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (payroll *Payroll) Pay(ctx context.Context, reference string, claim Claim) (string, error) {
	body, err := json.Marshal(struct {
		Reference   string `json:"reference"`
		ClaimNumber string `json:"claim_number"`
		Employee    string `json:"employee"`
		AmountUSD   USD    `json:"amount_usd"`
	}{reference, claim.Number, claim.Employee, claim.AmountUSD})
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
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("payroll returned HTTP %d", response.StatusCode)
	}
	var receipt struct {
		PaymentNumber string `json:"payment_number"`
		Reference     string `json:"reference"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 16<<10)).Decode(&receipt); err != nil {
		return "", fmt.Errorf("decode payroll receipt: %w", err)
	}
	if receipt.Reference != reference || strings.TrimSpace(receipt.PaymentNumber) == "" {
		return "", errors.New("payroll receipt has an invalid reference or payment number")
	}
	return receipt.PaymentNumber, nil
}
