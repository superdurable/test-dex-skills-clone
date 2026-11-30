// Command controller runs the parking-to-treasury export agreement and lets an
// operator drive it. External services are replaced by fixed-result fakes.
//
//	controller worker                run the Dex Worker (keep it running)
//	controller start <totalExports>  start the agreement
//	controller now                   run the next export right now
//	controller skip                  skip the next export
//	controller retry <n>             retry failed export n
//	controller skip-failed <n>       skip failed export n
//	controller state                 print progress and failed exports
//
// Env: DEX_ADDRESS (default localhost:8801), AGREEMENT_ID,
// LEDGER_REJECT=2,5 makes the fake ledger reject those export numbers.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	parkingsync "parkingsync"
)

// ---- fixed-result fakes ----

type fakeTakings struct{}

func (fakeTakings) SumTakingsSince(_ context.Context, sinceSeq, seq int) (int64, error) {
	return int64(seq-sinceSeq) * 125_000, nil // fixed: 1,250.00 per export period
}

type fakeLedger struct{ reject map[string]bool }

func (l fakeLedger) Book(_ context.Context, ref string, _ int64) error {
	n := ref[strings.LastIndex(ref, "-")+1:]
	if l.reject[n] {
		return errors.New("ledger rejected booking " + ref + ": period closed")
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func run() error {
	if len(os.Args) < 2 {
		return errors.New("usage: controller worker|start N|now|skip|retry N|skip-failed N|state")
	}
	reject := map[string]bool{}
	for _, n := range strings.Split(os.Getenv("LEDGER_REJECT"), ",") {
		if n != "" {
			reject[n] = true
		}
	}
	addr := env("DEX_ADDRESS", "localhost:8801")
	flowID := env("AGREEMENT_ID", "parking-treasury-sync")

	cache, err := blobcache.New(&blobcache.Config{Dir: env("DEX_CACHE_DIR", os.TempDir()+"/parkingsync-cache"), MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := parkingsync.NewTreasuryExportAgreementFlow(fakeTakings{}, fakeLedger{reject})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return err
	}
	defer client.Close()

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	call, ccancel := func() (context.Context, context.CancelFunc) { return context.WithTimeout(ctx, 30*time.Second) }()
	defer ccancel()

	arg := func() (int, error) {
		if len(os.Args) < 3 {
			return 0, errors.New("missing number argument")
		}
		return strconv.Atoi(os.Args[2])
	}

	switch os.Args[1] {
	case "worker":
		worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
			FlowServiceAddress: addr,
			Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
		})
		if err != nil {
			return err
		}
		done := make(chan error, 1)
		go func() { done <- worker.Start() }()
		if err := worker.WaitPullRegistered(call); err != nil {
			return err
		}
		fmt.Println("worker running; Ctrl-C to stop")
		select {
		case err := <-done:
			return err
		case <-ctx.Done():
		}
		stop, c := context.WithTimeout(context.Background(), 30*time.Second)
		defer c()
		return worker.Stop(stop)
	case "start":
		n, err := arg()
		if err != nil {
			return err
		}
		_, err = client.StartFlow(call, flow, flowID, parkingsync.AgreementInput{TotalExports: n}, dex.StartFlowOptions{})
		return err
	case "now":
		return client.InvokeRPC(call, flowID, flow.RequestExportNow, nil, nil)
	case "skip":
		return client.InvokeRPC(call, flowID, flow.RequestSkipNextExport, nil, nil)
	case "retry", "skip-failed":
		n, err := arg()
		if err != nil {
			return err
		}
		rpc := flow.RequestFailedExportRetry
		if os.Args[1] == "skip-failed" {
			rpc = flow.RequestFailedExportSkip
		}
		return client.InvokeRPCWithOptions(call, flowID, rpc, n, nil, parkingsync.DecideOptions(n))
	case "state":
		var st parkingsync.AgreementState
		if err := client.InvokeRPC(call, flowID, flow.GetAgreementState, nil, &st); err != nil {
			return err
		}
		b, _ := json.MarshalIndent(st, "", "  ")
		fmt.Println(string(b))
		return nil
	}
	return errors.New("unknown command " + os.Args[1])
}
