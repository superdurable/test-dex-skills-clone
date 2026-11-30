package controller

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

// Handler exposes the controller over HTTP. Authentication is out of scope:
// X-Employee-ID stands in for the identity a real gateway would verify.
//
//	POST /conversation/start
//	POST /messages        {"messageId"?, "text"}
//	POST /stop            {"turnId"}
//	POST /approval        {"callId","requestDigest","approved"}
//	POST /model           {"model":"fast|careful"}
//	GET  /snapshot
//	GET  /history?token=current|<token>
//	GET  /answer?resume=<token>      live text, long poll
//	GET  /events?resume=<token>      answer lifecycle events, long poll
func (c *Controller) Handler() http.Handler {
	mux := http.NewServeMux()
	handle := func(pattern string, timeout time.Duration, fn func(ctx context.Context, r *http.Request, employee string) (any, error)) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			employee := r.Header.Get("X-Employee-ID")
			if !validEmployee(employee) {
				http.Error(w, "missing or invalid X-Employee-ID", http.StatusUnauthorized)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), timeout)
			defer cancel()
			out, err := fn(ctx, r, employee)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(out)
		})
	}
	handle("POST /conversation/start", 15*time.Second, func(ctx context.Context, _ *http.Request, e string) (any, error) {
		return map[string]bool{"started": true}, c.StartConversation(ctx, e)
	})
	handle("POST /messages", 15*time.Second, func(ctx context.Context, r *http.Request, e string) (any, error) {
		var body struct{ MessageID, Text string }
		if err := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<16)).Decode(&body); err != nil {
			return nil, err
		}
		if body.MessageID == "" {
			body.MessageID = newID()
		}
		result, err := c.SendMessage(ctx, e, body.MessageID, body.Text)
		return map[string]any{"messageId": body.MessageID, "result": result}, err
	})
	handle("POST /stop", 15*time.Second, func(ctx context.Context, r *http.Request, e string) (any, error) {
		var body struct{ TurnID string }
		if err := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<12)).Decode(&body); err != nil {
			return nil, err
		}
		return c.Stop(ctx, e, body.TurnID)
	})
	handle("POST /approval", 15*time.Second, func(ctx context.Context, r *http.Request, e string) (any, error) {
		var body struct {
			CallID, RequestDigest string
			Approved              bool
		}
		if err := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<12)).Decode(&body); err != nil {
			return nil, err
		}
		return c.Decide(ctx, e, body.CallID, body.RequestDigest, body.Approved)
	})
	handle("POST /model", 15*time.Second, func(ctx context.Context, r *http.Request, e string) (any, error) {
		var body struct{ Model string }
		if err := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<10)).Decode(&body); err != nil {
			return nil, err
		}
		return c.SetModel(ctx, e, body.Model)
	})
	handle("GET /snapshot", 15*time.Second, func(ctx context.Context, _ *http.Request, e string) (any, error) {
		return c.Snapshot(ctx, e)
	})
	handle("GET /history", 15*time.Second, func(ctx context.Context, r *http.Request, e string) (any, error) {
		token := r.URL.Query().Get("token")
		if token == "" {
			token = "current"
		}
		return c.HistoryPage(ctx, e, token)
	})
	handle("GET /answer", 60*time.Second, func(ctx context.Context, r *http.Request, e string) (any, error) {
		text, next, timedOut, err := c.ReadAnswer(ctx, e, r.URL.Query().Get("resume"))
		if errors.Is(err, context.DeadlineExceeded) {
			return map[string]any{"text": "", "resume": r.URL.Query().Get("resume"), "timedOut": true}, nil
		}
		return map[string]any{"text": text, "resume": next, "timedOut": timedOut}, err
	})
	handle("GET /events", 60*time.Second, func(ctx context.Context, r *http.Request, e string) (any, error) {
		event, next, timedOut, err := c.ReadEvents(ctx, e, r.URL.Query().Get("resume"))
		if errors.Is(err, context.DeadlineExceeded) {
			return map[string]any{"resume": r.URL.Query().Get("resume"), "timedOut": true}, nil
		}
		return map[string]any{"event": event, "resume": next, "timedOut": timedOut}, err
	})
	return mux
}

func validEmployee(id string) bool {
	_, err := flowID(id)
	return err == nil
}

func newID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
