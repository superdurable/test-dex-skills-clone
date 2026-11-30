// Command controller is a minimal controller for the budget revision round.
// It hosts the Worker (with fake services), starts a round, reads its state
// while it runs, and prints the final report.
//
//	controller -server 127.0.0.1:8801 [-round ID] [-adjustments file.json]
//
// Without -adjustments it runs a demo round with one adjustment per outcome.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"time"

	"budgetround/budget"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run() error {
	server := flag.String("server", "127.0.0.1:8801", "Dex Server address printed by dexcli dev")
	roundID := flag.String("round", "", "round ID, for example 2026-Q4 (default: demo-<time>)")
	file := flag.String("adjustments", "", "JSON file with a list of adjustments (default: demo set)")
	flag.Parse()

	adjustments := demoAdjustments()
	if *file != "" {
		data, err := os.ReadFile(*file)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(data, &adjustments); err != nil {
			return err
		}
	}
	id := *roundID
	if id == "" {
		id = "demo-" + time.Now().UTC().Format("20060102-150405")
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	cacheDir, err := os.MkdirTemp("", "budget-controller-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)

	app, err := budget.StartApplication(*server, cacheDir, budget.FakeApprovalService{}, budget.NewFakeSpreadsheetService())
	if err != nil {
		return err
	}
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := app.Stop(drain); err != nil {
			fmt.Fprintln(os.Stderr, "stop:", err)
		}
	}()

	startCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = app.StartRound(startCtx, id, budget.RoundInput{Adjustments: adjustments})
	cancel()
	if err != nil {
		return err
	}
	fmt.Printf("round %s started with %d adjustments\n", id, len(adjustments))

	// Read the state while the round runs, then wait for the report.
	readCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	state, err := app.ReadRoundState(readCtx, id)
	cancel()
	if err != nil {
		return err
	}
	fmt.Printf("status: %q\n", state.Status)

	waitCtx, cancel := context.WithTimeout(ctx, 2*time.Hour)
	defer cancel()
	if _, err := app.WaitForReport(waitCtx, id); err != nil {
		return err
	}
	readCtx, cancel = context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	state, err = app.ReadRoundState(readCtx, id)
	if err != nil {
		return err
	}
	fmt.Printf("status: %q\n\n%s", state.Status, state.Report)
	return nil
}

func demoAdjustments() []budget.Adjustment {
	return []budget.Adjustment{
		{Department: "Facilities", Amount: 50_000},
		{Department: "Marketing", Amount: -20_000, Obsolete: true},
		{Department: "Engineering", Amount: 120_000, FailOpenDraft: true},
		{Department: "Sales", Amount: 75_000, FailSave: true},
		{Department: "Legal", Amount: -5_000},
	}
}
