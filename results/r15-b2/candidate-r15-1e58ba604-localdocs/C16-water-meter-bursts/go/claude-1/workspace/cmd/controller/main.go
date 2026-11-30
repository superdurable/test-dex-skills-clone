// Controller: starts the Worker and exposes the gateway/operator actions over HTTP.
//
//	POST /readings            {"meterId":"M-1","sequence":1,"volumeLiters":3.2}  -> accept a reading
//	GET  /meters/{id}/progress                                                  -> done / pending counts
package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/signal"
	"time"

	"meterreadings/meter"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	servicesURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if servicesURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is required")
	}
	c, err := meter.NewController(env("DEX_ADDRESS", "localhost:8801"), env("CACHE_DIR", "./.cache"), servicesURL)
	if err != nil {
		log.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /readings", func(w http.ResponseWriter, r *http.Request) {
		var rd meter.Reading
		if err := json.NewDecoder(r.Body).Decode(&rd); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		if err := c.Accept(ctx, rd); err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable) // gateway sends it again
			return
		}
		w.WriteHeader(http.StatusAccepted)
	})
	mux.HandleFunc("GET /meters/{id}/progress", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		p, err := c.Progress(ctx, r.PathValue("id"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		json.NewEncoder(w).Encode(p)
	})
	srv := &http.Server{Addr: env("LISTEN_ADDR", ":8090"), Handler: mux}
	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt)
		<-sig
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		srv.Shutdown(ctx)
		c.Stop(ctx)
	}()
	log.Printf("listening on %s", srv.Addr)
	if err := srv.ListenAndServe(); err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
