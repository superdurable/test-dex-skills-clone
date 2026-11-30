// Command controller runs the Worker for the budget revision round and a minimal HTTP controller:
//
//	POST /rounds              start a round: {"roundId":"2026-Q4","adjustments":[{"department":"Marketing","amountUsd":1200}]}
//	GET  /rounds/{id}         state: Flow status plus every department's current outcome
//	GET  /rounds/{id}/report  the finance report once the round has ended (add ?format=text for plain text)
//
// Environment: DEX_TEST_SERVICES_URL (required), DEX_SERVER_ADDRESS (default 127.0.0.1:8801),
// CONTROLLER_ADDR (default 127.0.0.1:8080), CACHE_DIR (default a temp dir).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"budgetround/budget"
)

type controller struct {
	client *dex.Client
	flow   *budget.BudgetRevisionRoundFlow
}

func flowID(round string) string { return "budget-round-" + round }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (c *controller) startRound(w http.ResponseWriter, r *http.Request) {
	var in budget.RoundInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		fail(w, 400, "invalid JSON: "+err.Error())
		return
	}
	in.RoundID = strings.TrimSpace(in.RoundID)
	if in.RoundID == "" || strings.ContainsAny(in.RoundID, "/ ") {
		fail(w, 400, "roundId is required and must not contain spaces or '/'")
		return
	}
	if len(in.Adjustments) > 400 { // one Flow run holds at most 1000 active Steps
		fail(w, 400, "at most 400 departments per round")
		return
	}
	seen := map[string]bool{}
	for _, a := range in.Adjustments {
		if strings.TrimSpace(a.Department) == "" || seen[a.Department] {
			fail(w, 400, "each adjustment needs a unique, non-empty department")
			return
		}
		seen[a.Department] = true
	}
	// Retrying the same start (same round) is safe: the request ID is derived from the round.
	reqID := "start-" + in.RoundID
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	runID, err := c.client.StartFlow(ctx, c.flow, flowID(in.RoundID), in, dex.StartFlowOptions{
		RequestID:      &reqID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, "a round with this roundId already exists")
		return
	}
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	writeJSON(w, 202, map[string]string{"roundId": in.RoundID, "flowId": flowID(in.RoundID), "runId": runID})
}

type roundState struct {
	RoundID     string                     `json:"roundId"`
	Status      string                     `json:"status"`
	Departments []budget.DepartmentOutcome `json:"departments"`
}

func (c *controller) read(ctx context.Context, round string) (*roundState, *budget.Report, int, error) {
	id := flowID(round)
	desc, err := c.client.DescribeFlow(ctx, id)
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		return nil, nil, 404, errors.New("unknown round")
	}
	if err != nil {
		return nil, nil, 502, err
	}
	var outcomes []budget.DepartmentOutcome
	var report budget.Report
	res, err := c.client.GetAttributes(ctx, id,
		dex.ReadAttribute(budget.Outcomes, &outcomes), dex.ReadAttribute(budget.RoundReport, &report))
	if err != nil {
		return nil, nil, 502, err
	}
	st := &roundState{RoundID: round, Status: fmt.Sprint(desc.Status), Departments: outcomes}
	if res.IsSet(budget.RoundReport) {
		return st, &report, 200, nil
	}
	return st, nil, 200, nil
}

func (c *controller) getRound(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	st, _, code, err := c.read(ctx, r.PathValue("id"))
	if err != nil {
		fail(w, code, err.Error())
		return
	}
	writeJSON(w, 200, st)
}

func (c *controller) getReport(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	_, rep, code, err := c.read(ctx, r.PathValue("id"))
	if err != nil {
		fail(w, code, err.Error())
		return
	}
	if rep == nil {
		fail(w, 409, "the round has not ended yet")
		return
	}
	if r.URL.Query().Get("format") != "text" {
		writeJSON(w, 200, rep)
		return
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Budget revision round %s, ended %s\n\n", rep.RoundID, rep.FinishedAt)
	fmt.Fprintf(&b, "%-20s %12s  %-10s %-32s %-32s %s\n", "Department", "Amount USD", "Outcome", "Apply started", "Apply finished", "Detail")
	for _, d := range rep.Departments {
		fmt.Fprintf(&b, "%-20s %12.2f  %-10s %-32s %-32s %s\n", d.Department, d.AmountUSD, d.Status,
			orDash(d.ApplyStartedAt), orDash(d.ApplyFinishedAt), d.Detail)
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte(b.String()))
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	servicesURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if servicesURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is required")
	}
	dexAddr := env("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
	cacheDir := os.Getenv("CACHE_DIR")
	if cacheDir == "" {
		d, err := os.MkdirTemp("", "budget-round-cache-")
		if err != nil {
			log.Fatal(err)
		}
		cacheDir = d
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		log.Fatal(err)
	}
	flow := budget.NewFlow(budget.NewServices(servicesURL))
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		log.Fatal(err)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddr})
	if err != nil {
		log.Fatal(err)
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		log.Fatal(err)
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	startCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	if err := worker.WaitPullRegistered(startCtx); err != nil {
		log.Fatal("worker did not register: ", err)
	}
	cancel()

	c := &controller{client: client, flow: flow}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /rounds", c.startRound)
	mux.HandleFunc("GET /rounds/{id}", c.getRound)
	mux.HandleFunc("GET /rounds/{id}/report", c.getReport)
	srv := &http.Server{Addr: env("CONTROLLER_ADDR", "127.0.0.1:8080"), Handler: mux}
	go func() {
		log.Printf("controller listening on %s", srv.Addr)
		if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdown)
	_ = worker.Stop(shutdown)
	<-workerResult
	_ = client.Close()
	_ = cache.Close()
}
