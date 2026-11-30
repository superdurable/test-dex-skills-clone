package agreement

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type Services struct {
	baseURL string
	client  *http.Client
}

func NewServices(baseURL string) (*Services, error) {
	u, err := url.Parse(baseURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{
		baseURL: strings.TrimRight(u.String(), "/"),
		client: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

func (s *Services) takings(ctx context.Context, agreementID string, number int) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	query := url.Values{
		"agreement_id":  {agreementID},
		"export_number": {strconv.Itoa(number)},
	}
	var response struct {
		AmountCents *int64 `json:"amount_cents"`
	}
	err := s.call(ctx, http.MethodGet, "/meters/takings?"+query.Encode(), nil, &response)
	if err != nil {
		return 0, fmt.Errorf("read meter takings: %w", err)
	}
	if response.AmountCents == nil {
		return 0, fmt.Errorf("meter response did not include amount_cents")
	}
	return *response.AmountCents, nil
}

type bookingRequest struct {
	Reference    string `json:"reference"`
	AgreementID  string `json:"agreement_id"`
	ExportNumber int    `json:"export_number"`
	AmountCents  int64  `json:"amount_cents"`
}

func (s *Services) book(ctx context.Context, booking bookingRequest) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Hour+5*time.Second)
	defer cancel()
	body, err := json.Marshal(booking)
	if err != nil {
		return "", err
	}
	var response struct {
		BookingID string `json:"booking_id"`
		Reference string `json:"reference"`
	}
	if err := s.call(ctx, http.MethodPost, "/ledger/bookings", bytes.NewReader(body), &response); err != nil {
		return "", fmt.Errorf("book treasury takings: %w", err)
	}
	if response.BookingID == "" || response.Reference != booking.Reference {
		return "", fmt.Errorf("ledger response lacked a booking ID or returned a different reference")
	}
	return response.BookingID, nil
}

func (s *Services) call(ctx context.Context, method, path string, body io.Reader, output any) error {
	request, err := http.NewRequestWithContext(ctx, method, s.baseURL+path, body)
	if err != nil {
		return err
	}
	request.Header.Set("Accept", "application/json")
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := s.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	decoder := json.NewDecoder(io.LimitReader(response.Body, 16<<10))
	if response.StatusCode != http.StatusOK {
		var result struct {
			Error string `json:"error"`
		}
		if err := decoder.Decode(&result); err == nil && result.Error != "" {
			return fmt.Errorf("HTTP %d: %s", response.StatusCode, result.Error)
		}
		return fmt.Errorf("HTTP %s", response.Status)
	}
	return decoder.Decode(output)
}
