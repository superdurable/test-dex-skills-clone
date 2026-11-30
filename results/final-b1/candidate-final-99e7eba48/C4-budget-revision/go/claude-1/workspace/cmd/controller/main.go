// Command controller is the minimal controller of the budget revision process.
//
//	controller worker                       run the process Worker with the fake services
//	controller start  -round ID [-file F]   start a round (sample round when no file)
//	controller status -round ID             read the round's state
//	controller report -round ID             wait for the round to end and print the report
//	controller demo                         worker + start + wait + report in one process
//
// The process has no operator actions: approval checks start by themselves, and
// the round ends by itself. Starting a round is the only user action.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"time"

	"financerevision/revision"
)

func sampleRound(roundID string) revision.RoundInput {
	return revision.RoundInput{RoundID: roundID, Adjustments: []revision.Adjustment{
		{Department: "Engineering", AmountCents: 150000},
		{Department: "Marketing", AmountCents: -20000, Flags: revision.Flags{FailOpenDraft: true}},
		{Department: "Sales", AmountCents: 5000, Flags: revision.Flags{ReportObsolete: true}},
		{Department: "Operations", AmountCents: 7500, Flags: revision.Flags{FailSave: true}},
		{Department: "Legal", AmountCents: 1200},
	}}
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: controller worker|start|status|report|demo [flags]")
		os.Exit(2)
	}
	flags := flag.NewFlagSet(os.Args[1], flag.ExitOnError)
	server := flags.String("server", "127.0.0.1:8801", "Dex Server address printed by dexcli dev")
	roundID := flags.String("round", "", "round ID")
	file := flags.String("file", "", "JSON file with a RoundInput; sample round if empty")
	timeout := flags.Duration("timeout", 2*time.Minute, "how long to wait")
	_ = flags.Parse(os.Args[2:])

	cacheDir, err := os.MkdirTemp("", "revision-cache-")
	fatal(err)
	defer os.RemoveAll(cacheDir)
	flow := revision.NewRevisionRoundFlow(revision.FakeApprovalService{}, revision.FakeSpreadsheetService{}, time.Now)
	command := os.Args[1]
	app, err := revision.StartApplication(*server, cacheDir, flow, command == "worker" || command == "demo")
	fatal(err)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		fatal(app.Stop(ctx))
	}()
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	switch command {
	case "worker":
		stop, stopCancel := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stopCancel()
		fmt.Println("worker running; Ctrl-C to stop")
		<-stop.Done()
	case "start", "demo":
		if *roundID == "" {
			*roundID = "demo-" + time.Now().UTC().Format("20060102-150405")
		}
		input := sampleRound(*roundID)
		if *file != "" {
			data, err := os.ReadFile(*file)
			fatal(err)
			fatal(json.Unmarshal(data, &input))
			input.RoundID = *roundID
		}
		fatal(app.StartRound(ctx, input))
		fmt.Println("started round", *roundID, "as flow", revision.FlowID(*roundID))
		if command == "demo" {
			printReport(ctx, app, *roundID)
		}
	case "status":
		progress, err := app.ReadProgress(ctx, *roundID)
		fatal(err)
		out, _ := json.MarshalIndent(progress, "", "  ")
		fmt.Println(string(out))
	case "report":
		printReport(ctx, app, *roundID)
	default:
		fatal(fmt.Errorf("unknown command %q", command))
	}
}

func printReport(ctx context.Context, app *revision.Runtime, roundID string) {
	result, err := app.WaitForReport(ctx, roundID)
	fatal(err)
	fmt.Println(result.Report)
}

func fatal(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}
