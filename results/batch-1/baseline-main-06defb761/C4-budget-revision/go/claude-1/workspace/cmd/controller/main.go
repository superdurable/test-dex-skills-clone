// Command controller starts a round against a running Worker, reads its state
// while it runs, and prints the final report. The process has no human
// actions: every step runs by itself, so there is nothing else to trigger.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"time"

	"budgetround/budgetround"
)

func main() {
	server := flag.String("server", "localhost:7233", "Dex Server address")
	roundID := flag.String("round", fmt.Sprintf("demo-%d", time.Now().Unix()), "round ID")
	timeout := flag.Duration("timeout", 2*time.Minute, "how long to wait for the report")
	flag.Parse()

	app, err := budgetround.StartClientOnly(*server)
	if err != nil {
		log.Fatal(err)
	}
	defer app.Close()

	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	input := budgetround.RoundInput{RoundID: *roundID, Adjustments: []budgetround.Adjustment{
		{Department: "engineering", AmountCents: 250_000_00},
		{Department: "marketing", AmountCents: -40_000_00},
		{Department: "legal", AmountCents: 10_000_00, Flags: budgetround.TestFlags{FailOpenDraft: true}},
		{Department: "operations", AmountCents: 5_000_00, Flags: budgetround.TestFlags{ReportObsolete: true}},
		{Department: "sales", AmountCents: 75_000_00, Flags: budgetround.TestFlags{FailSave: true}},
		{Department: "support", AmountCents: 1_000_00, Flags: budgetround.TestFlags{FailCheck: true}},
		{Department: "finance", AmountCents: 2_000_00},
	}}
	runID, err := app.StartRound(ctx, input)
	if err != nil {
		log.Fatalf("start: %v", err)
	}
	log.Printf("started %s (run %s)", budgetround.FlowID(*roundID), runID)

	// Read state while the round runs.
	go func() {
		for ctx.Err() == nil {
			time.Sleep(2 * time.Second)
			rows, err := app.ReadOutcomes(ctx, *roundID)
			if err != nil {
				return // the round has closed; the final read below covers it
			}
			log.Printf("progress: %d of %d departments resolved", len(rows), len(input.Adjustments))
		}
	}()

	report, err := app.WaitForReport(ctx, *roundID)
	if err != nil {
		log.Fatalf("wait: %v", err)
	}
	status, text, err := app.ReadStatusAndReport(ctx, *roundID)
	if err != nil {
		log.Fatalf("read: %v", err)
	}
	fmt.Printf("status: %s\n%s", status, text)
	_ = report
}
