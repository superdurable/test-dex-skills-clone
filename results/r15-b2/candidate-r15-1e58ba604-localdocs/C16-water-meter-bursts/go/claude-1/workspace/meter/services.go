package meter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Services calls the provided consumption and leak-detection services.
type Services struct {
	baseURL string
	http    *http.Client
}

func NewServices(baseURL string) *Services {
	return &Services{baseURL: strings.TrimRight(baseURL, "/"), http: &http.Client{Timeout: 20 * time.Second}}
}

func (s *Services) post(ctx context.Context, path string, body, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.baseURL+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("POST %s: status %d: %s", path, resp.StatusCode, data)
	}
	return json.Unmarshal(data, out)
}

// AddReading records the reading; the reference makes repeats harmless.
func (s *Services) AddReading(ctx context.Context, r Reading) error {
	var out struct {
		EntryNumber string `json:"entry_number"`
	}
	return s.post(ctx, "/consumption/readings", map[string]any{
		"reference":     fmt.Sprintf("%s:%d", r.MeterID, r.Sequence),
		"meter_id":      r.MeterID,
		"sequence":      r.Sequence,
		"volume_liters": r.VolumeLiters,
	}, &out)
}

// CheckLeak returns whether the reading suggests a leak.
func (s *Services) CheckLeak(ctx context.Context, r Reading) (bool, error) {
	var out struct {
		LeakSuspected bool `json:"leak_suspected"`
	}
	err := s.post(ctx, "/leak-detection/checks", map[string]any{
		"meter_id":      r.MeterID,
		"sequence":      r.Sequence,
		"volume_liters": r.VolumeLiters,
	}, &out)
	return out.LeakSuspected, err
}
