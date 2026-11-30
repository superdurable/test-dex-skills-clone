// Controller: starts the worker and exposes every user action and the state over HTTP (JSON).
//
//	POST /start?employee=E                 POST /send?employee=E  {"id":"..","text":".."}
//	POST /stop?employee=E[&turn=N]         POST /approve?employee=E {"callId":..,"fingerprint":..,"approved":true}
//	POST /model?employee=E {"model":"fast|careful"}
//	GET  /state?employee=E                 GET  /history?employee=E[&before=N&limit=N]
//	GET  /live?employee=E[&token=T]        (long-poll one live event)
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

	"travelassistant/travel"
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
	app, err := travel.StartApp(env("DEX_ADDRESS", "127.0.0.1:8801"), services, env("CACHE_DIR", os.TempDir()+"/travel-cache"))
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, v any, err error) {
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			v = map[string]string{"error": err.Error()}
		}
		_ = json.NewEncoder(w).Encode(v)
	}
	emp := func(r *http.Request) string { return r.URL.Query().Get("employee") }
	body := func(r *http.Request, v any) { _ = json.NewDecoder(r.Body).Decode(v) }
	ctxOf := func(r *http.Request) (context.Context, context.CancelFunc) {
		return context.WithTimeout(r.Context(), 60*time.Second)
	}
	mux.HandleFunc("/start", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := ctxOf(r)
		defer c()
		reply(w, map[string]bool{"ok": true}, app.Start(ctx, emp(r)))
	})
	mux.HandleFunc("/send", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := ctxOf(r)
		defer c()
		var b struct{ ID, Text string }
		body(r, &b)
		id, err := app.Send(ctx, emp(r), b.ID, b.Text)
		reply(w, map[string]string{"id": id}, err)
	})
	mux.HandleFunc("/stop", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := ctxOf(r)
		defer c()
		turn, _ := strconv.ParseInt(r.URL.Query().Get("turn"), 10, 64)
		out, err := app.StopAnswer(ctx, emp(r), turn)
		reply(w, out, err)
	})
	mux.HandleFunc("/approve", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := ctxOf(r)
		defer c()
		var d travel.Decision
		body(r, &d)
		reply(w, map[string]bool{"ok": true}, app.Decide(ctx, emp(r), d))
	})
	mux.HandleFunc("/model", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := ctxOf(r)
		defer c()
		var b struct{ Model string }
		body(r, &b)
		reply(w, map[string]bool{"ok": true}, app.SetModel(ctx, emp(r), b.Model))
	})
	mux.HandleFunc("/state", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := ctxOf(r)
		defer c()
		v, err := app.State(ctx, emp(r))
		reply(w, v, err)
	})
	mux.HandleFunc("/history", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := ctxOf(r)
		defer c()
		before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		msgs, next, err := app.HistoryPage(ctx, emp(r), before, limit)
		reply(w, map[string]any{"messages": msgs, "next": next}, err)
	})
	mux.HandleFunc("/live", func(w http.ResponseWriter, r *http.Request) {
		ctx, c := context.WithTimeout(r.Context(), 20*time.Second)
		defer c()
		ev, tok, err := app.ReadLive(ctx, emp(r), r.URL.Query().Get("token"))
		reply(w, map[string]any{"event": ev, "token": tok}, err)
	})
	srv := &http.Server{Addr: env("CONTROLLER_ADDR", "127.0.0.1:8090"), Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Println("controller listening on", srv.Addr)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	if err := app.Stop(ctx); err != nil {
		log.Println("stop:", err)
	}
}
