// Command controller starts the travel assistant Worker and exposes a minimal HTTP boundary.
//
// The employee is identified by the X-Employee-ID header. In production a trusted gateway sets it
// after authenticating the employee; this stand-in trusts it, and an employee can only ever reach
// the Flow derived from that header.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"travelassistant/controller"
	"travelassistant/travel"
)

func main() {
	dexAddress := env("DEX_ADDRESS", "localhost:8801")
	listen := env("LISTEN_ADDRESS", "127.0.0.1:8080")
	cacheDir, err := os.MkdirTemp("", "travel-blobcache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	app, err := controller.Start(ctx, dexAddress, cacheDir, travel.NewFixedServices())
	if err != nil {
		log.Fatalf("start: %v", err)
	}
	server := &http.Server{Addr: listen, Handler: routes(app), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx) // stop admitting requests first
		if err := app.Shutdown(shutdownCtx); err != nil {
			log.Printf("shutdown: %v", err)
		}
	}()
	log.Printf("travel controller listening on %s (dex %s)", listen, dexAddress)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func routes(app *controller.Controller) http.Handler {
	mux := http.NewServeMux()
	act := func(pattern string, handle func(ctx context.Context, employee string, r *http.Request) (any, error)) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			employee := r.Header.Get("X-Employee-ID")
			if employee == "" {
				http.Error(w, "X-Employee-ID header is required", http.StatusUnauthorized)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
			defer cancel()
			out, err := handle(ctx, employee, r)
			if err != nil {
				status := http.StatusInternalServerError
				var notFound *dex.FlowNotActiveOrNotFoundError
				switch {
				case errors.Is(err, controller.ErrBadEmployee), errors.Is(err, controller.ErrBadPageToken), errors.Is(err, travel.ErrInvalidInput), errors.Is(err, errBadBody):
					status = http.StatusBadRequest
				case errors.As(err, &notFound):
					status = http.StatusNotFound
				}
				http.Error(w, err.Error(), status)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(out)
		})
	}

	act("POST /conversation/start", func(ctx context.Context, e string, _ *http.Request) (any, error) {
		return map[string]bool{"started": true}, app.StartConversation(ctx, e)
	})
	act("POST /conversation/messages", func(ctx context.Context, e string, r *http.Request) (any, error) {
		var body struct {
			ID   string `json:"id"`
			Text string `json:"text"`
		}
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		if body.ID == "" {
			body.ID = newID() // a client that wants safe retries sends its own id
		}
		result, err := app.SendMessage(ctx, e, body.ID, body.Text)
		return map[string]any{"id": body.ID, "accepted": result.Accepted, "reason": result.Reason}, err
	})
	act("POST /conversation/stop", func(ctx context.Context, e string, _ *http.Request) (any, error) {
		return app.StopAnswer(ctx, e)
	})
	act("POST /conversation/approvals", func(ctx context.Context, e string, r *http.Request) (any, error) {
		var body travel.ApprovalResponse
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		return app.Respond(ctx, e, body)
	})
	act("PUT /conversation/model", func(ctx context.Context, e string, r *http.Request) (any, error) {
		var body struct {
			Model string `json:"model"`
		}
		if err := decode(r, &body); err != nil {
			return nil, err
		}
		model, err := app.SwitchModel(ctx, e, body.Model)
		return map[string]string{"model": model}, err
	})
	act("GET /conversation", func(ctx context.Context, e string, _ *http.Request) (any, error) {
		return app.State(ctx, e)
	})
	act("GET /conversation/history", func(ctx context.Context, e string, r *http.Request) (any, error) {
		return app.HistoryPage(ctx, e, r.URL.Query().Get("token"))
	})
	mux.HandleFunc("GET /conversation/stream", func(w http.ResponseWriter, r *http.Request) {
		employee := r.Header.Get("X-Employee-ID")
		if employee == "" {
			http.Error(w, "X-Employee-ID header is required", http.StatusUnauthorized)
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "streaming unsupported", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		token := r.URL.Query().Get("resume")
		for r.Context().Err() == nil {
			event, next, err := app.ReadAnswerStream(r.Context(), employee, token, 20*time.Second)
			if err != nil {
				fmt.Fprintf(w, "event: error\ndata: %q\n\n", err.Error())
				flusher.Flush()
				return
			}
			token = next
			if event == nil {
				fmt.Fprint(w, ": keep-alive\n\n")
			} else {
				data, _ := json.Marshal(map[string]any{"event": event, "resumeToken": token})
				fmt.Fprintf(w, "data: %s\n\n", data)
			}
			flusher.Flush()
		}
	})
	return mux
}

var errBadBody = errors.New("invalid request body")

func decode(r *http.Request, into any) error {
	r.Body = http.MaxBytesReader(nil, r.Body, 64<<10)
	if err := json.NewDecoder(r.Body).Decode(into); err != nil {
		return errors.Join(errBadBody, err)
	}
	return nil
}

func newID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
