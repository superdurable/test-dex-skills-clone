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
	"time"
)

type Payroll struct {
	endpoint string
	client   *http.Client
}

func NewPayroll(baseURL string) (*Payroll, error) {
	base, err := url.Parse(baseURL)
	if err != nil || base.Host == "" || (base.Scheme != "http" && base.Scheme != "https") ||
		base.RawQuery != "" || base.Fragment != "" || base.User != nil {
		return nil, errors.New("DEX_TEST_SERVICES_URL must be an HTTP base URL")
	}
	return &Payroll{
		endpoint: base.JoinPath("payroll", "payments").String(),
		client: &http.Client{
			Timeout: 15 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (p *Payroll) Pay(ctx context.Context, reference string, claim Claim) (string, error) {
	input := struct {
		Reference   string `json:"reference"`
		ClaimNumber string `json:"claim_number"`
		Employee    string `json:"employee"`
		Amount      USD    `json:"amount_usd"`
	}{reference, claim.Number, claim.Employee, claim.Amount}

	body, err := json.Marshal(input)
	if err != nil {
		return "", err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, p.endpoint, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := p.client.Do(request)
	if err != nil {
		return "", fmt.Errorf("payroll request: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
		return "", fmt.Errorf("payroll returned HTTP %d", response.StatusCode)
	}
	var result struct {
		Number    string `json:"payment_number"`
		Reference string `json:"reference"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&result); err != nil {
		return "", fmt.Errorf("decode payroll receipt: %w", err)
	}
	if result.Number == "" || result.Reference != reference {
		return "", errors.New("payroll receipt lacked a payment number or carried an unexpected reference")
	}
	return result.Number, nil
}
