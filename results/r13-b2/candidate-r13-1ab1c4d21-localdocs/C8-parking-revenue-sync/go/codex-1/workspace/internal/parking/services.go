package parking

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
)

type Services struct {
	base *url.URL
	http *http.Client
}

func NewServices(baseURL string) (*Services, error) {
	base, err := url.Parse(baseURL)
	if err != nil || base.Host == "" || (base.Scheme != "http" && base.Scheme != "https") {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")
	}
	return &Services{base: base, http: &http.Client{
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}}, nil
}

func (s *Services) takings(ctx context.Context, id string, number int) (int64, error) {
	target := s.base.JoinPath("meters/takings")
	query := target.Query()
	query.Set("agreement_id", id)
	query.Set("export_number", strconv.Itoa(number))
	target.RawQuery = query.Encode()

	var response struct {
		AmountCents *int64 `json:"amount_cents"`
	}
	if err := s.request(ctx, http.MethodGet, target, nil, &response); err != nil {
		return 0, fmt.Errorf("read meter takings: %w", err)
	}
	if response.AmountCents == nil {
		return 0, fmt.Errorf("meter response is missing amount_cents")
	}
	return *response.AmountCents, nil
}

func (s *Services) book(ctx context.Context, id string, job exportJob) (string, error) {
	ref := fmt.Sprintf("parking:%s:%d", id, job.Number)
	request := struct {
		Reference    string `json:"reference"`
		AgreementID  string `json:"agreement_id"`
		ExportNumber int    `json:"export_number"`
		AmountCents  int64  `json:"amount_cents"`
	}{ref, id, job.Number, *job.AmountCents}
	var response struct {
		BookingID string `json:"booking_id"`
		Reference string `json:"reference"`
	}
	if err := s.request(ctx, http.MethodPost, s.base.JoinPath("ledger/bookings"), request, &response); err != nil {
		return "", fmt.Errorf("book treasury export: %w", err)
	}
	if response.BookingID == "" || response.Reference != ref {
		return "", fmt.Errorf("ledger response is missing a booking ID or has a different reference")
	}
	return response.BookingID, nil
}

func (s *Services) request(ctx context.Context, method string, target *url.URL, body, result any) error {
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, target.String(), payload)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := s.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	decoder := json.NewDecoder(io.LimitReader(res.Body, 64<<10))
	if res.StatusCode != http.StatusOK {
		var failure struct {
			Error string `json:"error"`
		}
		if decoder.Decode(&failure) == nil && failure.Error != "" {
			return fmt.Errorf("HTTP %d: %s", res.StatusCode, failure.Error)
		}
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	return decoder.Decode(result)
}
