package parkingsync

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// HTTPLedger calls the provided parking-meter and treasury-ledger services.
type HTTPLedger struct {
	BaseURL string
	Client  *http.Client // no overall timeout: the attempt context bounds each call
}

func NewHTTPLedger(baseURL string) *HTTPLedger {
	return &HTTPLedger{BaseURL: strings.TrimRight(baseURL, "/"), Client: &http.Client{}}
}

func (l *HTTPLedger) do(ctx context.Context, req *http.Request, out any) error {
	resp, err := l.Client.Do(req.WithContext(ctx))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		var e struct {
			Error string `json:"error"`
		}
		msg := strings.TrimSpace(string(body))
		if json.Unmarshal(body, &e) == nil && e.Error != "" {
			msg = e.Error
		}
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, msg)
	}
	return json.Unmarshal(body, out)
}

func (l *HTTPLedger) Takings(ctx context.Context, agreementID string, export int) (int64, error) {
	q := url.Values{"agreement_id": {agreementID}, "export_number": {fmt.Sprint(export)}}
	req, err := http.NewRequest(http.MethodGet, l.BaseURL+"/meters/takings?"+q.Encode(), nil)
	if err != nil {
		return 0, err
	}
	var out struct {
		AmountCents int64 `json:"amount_cents"`
	}
	if err := l.do(ctx, req, &out); err != nil {
		return 0, fmt.Errorf("meter takings: %w", err)
	}
	return out.AmountCents, nil
}

func (l *HTTPLedger) Book(ctx context.Context, reference, agreementID string, export int, amountCents int64) (string, error) {
	payload, _ := json.Marshal(map[string]any{
		"reference": reference, "agreement_id": agreementID,
		"export_number": export, "amount_cents": amountCents,
	})
	req, err := http.NewRequest(http.MethodPost, l.BaseURL+"/ledger/bookings", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	var out struct {
		BookingID string `json:"booking_id"`
	}
	if err := l.do(ctx, req, &out); err != nil {
		return "", fmt.Errorf("ledger booking: %w", err)
	}
	return out.BookingID, nil
}
