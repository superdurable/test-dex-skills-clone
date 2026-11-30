// Command controller starts the Worker and a minimal HTTP API:
//
//	POST /agreements/{id}                {"totalExports":360}  start
//	POST /agreements/{id}/export-now                           export the next one now
//	POST /agreements/{id}/skip-next                            skip the next export
//	POST /agreements/{id}/exports/{n}/retry                    retry a failed export
//	POST /agreements/{id}/exports/{n}/skip                     skip a failed export
//	GET  /agreements/{id}                                      progress + failed exports waiting
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"parkingsync/parkingsync"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	services := os.Getenv("DEX_TEST_SERVICES_URL")
	if services == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is required")
	}
	cacheDir, err := os.MkdirTemp("", "parkingsync-cache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	app, err := parkingsync.StartApp(env("DEX_ADDRESS", "localhost:8801"), cacheDir, parkingsync.NewHTTPLedger(services))
	if err != nil {
		log.Fatal(err)
	}

	reply := func(w http.ResponseWriter, code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(v)
	}
	fail := func(w http.ResponseWriter, err error) {
		code := http.StatusConflict
		var nf *dex.FlowNotActiveOrNotFoundError
		if errors.As(err, &nf) {
			code = http.StatusNotFound
		}
		reply(w, code, map[string]string{"error": err.Error()})
	}
	call := func(r *http.Request) (context.Context, context.CancelFunc) {
		return context.WithTimeout(r.Context(), 30*time.Second)
	}
	done := func(w http.ResponseWriter, id string, err error) {
		if err != nil {
			fail(w, err)
			return
		}
		reply(w, http.StatusOK, map[string]string{"status": "accepted", "agreement": id})
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /agreements/{id}", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			TotalExports int `json:"totalExports"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			reply(w, 400, map[string]string{"error": err.Error()})
			return
		}
		ctx, cancel := call(r)
		defer cancel()
		done(w, r.PathValue("id"), app.StartAgreement(ctx, r.PathValue("id"), body.TotalExports))
	})
	mux.HandleFunc("POST /agreements/{id}/export-now", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := call(r)
		defer cancel()
		done(w, r.PathValue("id"), app.ExportNow(ctx, r.PathValue("id")))
	})
	mux.HandleFunc("POST /agreements/{id}/skip-next", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := call(r)
		defer cancel()
		done(w, r.PathValue("id"), app.SkipNextExport(ctx, r.PathValue("id")))
	})
	decide := func(decision string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			n, err := strconv.Atoi(r.PathValue("n"))
			if err != nil {
				reply(w, 400, map[string]string{"error": "bad export number"})
				return
			}
			ctx, cancel := call(r)
			defer cancel()
			done(w, r.PathValue("id"), app.Decide(ctx, r.PathValue("id"), n, decision))
		}
	}
	mux.HandleFunc("POST /agreements/{id}/exports/{n}/retry", decide(parkingsync.DecisionRetry))
	mux.HandleFunc("POST /agreements/{id}/exports/{n}/skip", decide(parkingsync.DecisionSkip))
	mux.HandleFunc("GET /agreements/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := call(r)
		defer cancel()
		view, err := app.Get(ctx, r.PathValue("id"))
		if err != nil {
			fail(w, err)
			return
		}
		reply(w, 200, view)
	})

	srv := &http.Server{Addr: env("CONTROLLER_ADDR", "127.0.0.1:8080"), Handler: mux}
	go func() {
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
		<-stop
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		srv.Shutdown(ctx)
		app.Stop(ctx)
	}()
	log.Printf("controller listening on %s", srv.Addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
