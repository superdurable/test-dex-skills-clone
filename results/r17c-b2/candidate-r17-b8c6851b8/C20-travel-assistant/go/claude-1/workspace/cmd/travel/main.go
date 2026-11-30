// Command travel runs the Worker and a minimal HTTP controller of the travel assistant.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"syscall"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"travelassistant/travel"
)

var employeeRE = regexp.MustCompile(`^[A-Za-z0-9._@-]{1,100}$`)

func main() {
	dexAddr := flag.String("dex-address", envOr("DEX_ADDRESS", "127.0.0.1:8801"), "Dex Server gRPC address")
	listen := flag.String("listen", envOr("TRAVEL_LISTEN", "127.0.0.1:8080"), "controller listen address")
	cacheDir := flag.String("cache-dir", envOr("TRAVEL_CACHE_DIR", ".local/worker-cache"), "blob cache directory")
	flag.Parse()

	app, err := travel.StartApp(*dexAddr, *cacheDir, os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		log.Fatalf("start: %v", err)
	}
	c := &controller{app: app}
	srv := &http.Server{Addr: *listen, Handler: c.routes()}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("travel assistant: controller on http://%s, Dex at %s", *listen, *dexAddr)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	if err := app.Stop(ctx); err != nil {
		log.Printf("stop: %v", err)
	}
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

type controller struct{ app *travel.App }

func (c *controller) routes() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	m.HandleFunc("POST /employees/{emp}/start", c.emp(c.start))
	m.HandleFunc("POST /employees/{emp}/messages", c.emp(c.send))
	m.HandleFunc("POST /employees/{emp}/stop", c.emp(c.stop))
	m.HandleFunc("POST /employees/{emp}/approvals", c.emp(c.approve))
	m.HandleFunc("PUT /employees/{emp}/model", c.emp(c.model))
	m.HandleFunc("GET /employees/{emp}/state", c.emp(c.state))
	m.HandleFunc("GET /employees/{emp}/history", c.emp(c.history))
	m.HandleFunc("GET /employees/{emp}/stream", c.emp(c.stream))
	return m
}

type handler func(w http.ResponseWriter, r *http.Request, emp string)

func (c *controller) emp(h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		emp := r.PathValue("emp")
		if !employeeRE.MatchString(emp) {
			writeJSON(w, 400, errBody("invalid employee id"))
			return
		}
		h(w, r, emp)
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func errBody(s string) map[string]string { return map[string]string{"error": s} }

func fail(w http.ResponseWriter, err error) {
	var nf *dex.FlowNotActiveOrNotFoundError
	switch {
	case errors.As(err, &nf):
		writeJSON(w, 404, errBody("conversation not started; POST /employees/{id}/start"))
	default:
		writeJSON(w, 500, errBody(err.Error()))
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		writeJSON(w, 400, errBody("bad JSON: "+err.Error()))
		return false
	}
	return true
}

func (c *controller) ctx(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), 30*time.Second)
}

func (c *controller) start(w http.ResponseWriter, r *http.Request, emp string) {
	ctx, cancel := c.ctx(r)
	defer cancel()
	run, err := c.app.Start(ctx, emp)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"flowId": travel.FlowIDFor(emp), "runId": run})
}

// ensure starts the conversation on first use.
func (c *controller) ensure(ctx context.Context, emp string) error {
	_, err := c.app.Start(ctx, emp)
	return err
}

func (c *controller) send(w http.ResponseWriter, r *http.Request, emp string) {
	var in struct{ ID, Text string }
	if !decode(w, r, &in) {
		return
	}
	ctx, cancel := c.ctx(r)
	defer cancel()
	if err := c.ensure(ctx, emp); err != nil {
		fail(w, err)
		return
	}
	out, err := c.app.Send(ctx, emp, in.ID, in.Text)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 202, out)
}

func (c *controller) stop(w http.ResponseWriter, r *http.Request, emp string) {
	var in struct{ Turn int64 }
	if r.ContentLength != 0 && !decode(w, r, &in) {
		return
	}
	ctx, cancel := c.ctx(r)
	defer cancel()
	out, err := c.app.StopAnswer(ctx, emp, in.Turn)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

func (c *controller) approve(w http.ResponseWriter, r *http.Request, emp string) {
	var in struct {
		CallID  string `json:"callId"`
		Approve bool   `json:"approve"`
	}
	if !decode(w, r, &in) {
		return
	}
	ctx, cancel := c.ctx(r)
	defer cancel()
	out, err := c.app.Decide(ctx, emp, in.CallID, in.Approve)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

func (c *controller) model(w http.ResponseWriter, r *http.Request, emp string) {
	var in struct{ Model string }
	if !decode(w, r, &in) {
		return
	}
	ctx, cancel := c.ctx(r)
	defer cancel()
	if err := c.ensure(ctx, emp); err != nil {
		fail(w, err)
		return
	}
	out, err := c.app.SetModel(ctx, emp, in.Model)
	if err != nil {
		writeJSON(w, 400, errBody(err.Error()))
		return
	}
	writeJSON(w, 200, out)
}

func (c *controller) state(w http.ResponseWriter, r *http.Request, emp string) {
	ctx, cancel := c.ctx(r)
	defer cancel()
	out, err := c.app.State(ctx, emp)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

func (c *controller) history(w http.ResponseWriter, r *http.Request, emp string) {
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	ctx, cancel := c.ctx(r)
	defer cancel()
	out, err := c.app.History(ctx, emp, before, limit)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, out)
}

// stream sends the live answer as server-sent events until the client leaves.
// Resume with ?token=<id of the last event>.
func (c *controller) stream(w http.ResponseWriter, r *http.Request, emp string) {
	fl, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, 500, errBody("streaming unsupported"))
		return
	}
	token := r.URL.Query().Get("token")
	if token == "" {
		token = r.Header.Get("Last-Event-ID")
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(200)
	fl.Flush()
	for r.Context().Err() == nil {
		ctx, cancel := context.WithTimeout(r.Context(), 40*time.Second)
		ev, next, err := c.app.ReadAnswer(ctx, emp, token)
		cancel()
		var lp *dex.LongPollTimeoutError
		if err != nil {
			if errors.As(err, &lp) || errors.Is(err, context.DeadlineExceeded) {
				fmt.Fprint(w, ": keepalive\n\n")
				fl.Flush()
				continue
			}
			if r.Context().Err() != nil {
				return
			}
			fmt.Fprintf(w, "event: error\ndata: %q\n\n", err.Error())
			fl.Flush()
			return
		}
		token = next
		b, _ := json.Marshal(ev)
		fmt.Fprintf(w, "id: %s\ndata: %s\n\n", token, b)
		fl.Flush()
	}
}
