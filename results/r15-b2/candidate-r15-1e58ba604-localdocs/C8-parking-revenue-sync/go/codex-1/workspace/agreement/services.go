package agreement

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const bookingTimeout = 2*time.Hour + 5*time.Second

type Services struct {
	baseURL string
	client  *http.Client
}

func NewServices(baseURL string) (*Services, error) {
	u, err := url.Parse(baseURL)
	if err != nil || u == nil || u.Hostname() == "" ||
		(u.Scheme != "http" && u.Scheme != "https") || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		baseURL: strings.TrimRight(baseURL, "/"),
		client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}, nil
}

func (s *Services) takings(ctx context.Context, agreementID string, number int) (int64, error) {
	query := url.Values{"agreement_id": {agreementID}, "export_number": {strconv.Itoa(number)}}
	var result struct {
		Amount *int64 `json:"amount_cents"`
	}
	if err := s.request(ctx, 10*time.Second, http.MethodGet, "/meters/takings?"+query.Encode(), nil, &result); err != nil {
		return 0, fmt.Errorf("read meter takings: %w", err)
	}
	if result.Amount == nil {
		return 0, fmt.Errorf("read meter takings: missing amount_cents")
	}
	return *result.Amount, nil
}

func (s *Services) book(ctx context.Context, agreementID string, export Export) (string, error) {
	if export.Amount == nil {
		return "", fmt.Errorf("book ledger: missing frozen amount")
	}
	// Hashing the agreement ID keeps the reference short and unambiguous even
	// when agreement IDs contain spaces or separators.
	booking := struct {
		Reference    string `json:"reference"`
		AgreementID  string `json:"agreement_id"`
		ExportNumber int    `json:"export_number"`
		Amount       int64  `json:"amount_cents"`
	}{
		Reference:   fmt.Sprintf("parking:%x:%d", sha256.Sum256([]byte(agreementID)), export.Number),
		AgreementID: agreementID, ExportNumber: export.Number, Amount: *export.Amount,
	}
	var result struct {
		BookingID string `json:"booking_id"`
		Reference string `json:"reference"`
	}
	if err := s.request(ctx, bookingTimeout, http.MethodPost, "/ledger/bookings", booking, &result); err != nil {
		return "", fmt.Errorf("book ledger: %w", err)
	}
	if result.BookingID == "" || result.Reference != booking.Reference {
		return "", fmt.Errorf("book ledger: response lacks a matching booking receipt")
	}
	return result.BookingID, nil
}

func (s *Services) request(ctx context.Context, timeout time.Duration, method, path string, input, output any) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var body io.Reader
	if input != nil {
		data, err := json.Marshal(input)
		if err != nil {
			return err
		}
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.baseURL+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	decoder := json.NewDecoder(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		var problem struct {
			Error string `json:"error"`
		}
		if err := decoder.Decode(&problem); err == nil && problem.Error != "" {
			return fmt.Errorf("HTTP %d: %s", resp.StatusCode, problem.Error)
		}
		return fmt.Errorf("HTTP %s", resp.Status)
	}
	return decoder.Decode(output)
}
