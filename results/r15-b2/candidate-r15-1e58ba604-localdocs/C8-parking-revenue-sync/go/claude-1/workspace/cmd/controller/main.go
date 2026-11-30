// Command controller runs the Worker and drives the parking sync agreement.
//
//	controller [--address host:port] [--cache-dir dir] <command> [args]
//
//	worker                              run the Dex Worker (blocks until SIGINT/SIGTERM)
//	start <agreement-id> <exports> [intervalSeconds]
//	export-now <agreement-id> [operator]
//	skip-next <agreement-id> [operator]
//	retry <agreement-id> <export> [operator]
//	skip <agreement-id> <export> [operator]     skip a failed export
//	status <agreement-id>
//	wait <agreement-id>                 wait until the agreement ends
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"parkingsync/parking"
)

func main() {
	address := flag.String("address", envOr("DEX_ADDRESS", "127.0.0.1:8801"), "Dex Server gRPC address")
	cacheDir := flag.String("cache-dir", envOr("DEX_CACHE_DIR", ".local/worker-cache"), "blob cache directory")
	flag.Parse()
	args := flag.Args()
	if len(args) == 0 {
		fatal(errors.New("missing command; see the header of cmd/controller/main.go"))
	}
	base := os.Getenv("DEX_TEST_SERVICES_URL")
	if base == "" {
		fatal(errors.New("DEX_TEST_SERVICES_URL is not set"))
	}
	flow := parking.NewFlow(&parking.Services{BaseURL: base, HTTP: &http.Client{}})
	cache, err := blobcache.New(&blobcache.Config{Dir: *cacheDir, MaxBytes: 1 << 28})
	check(err)
	defer cache.Close()
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	check(err)
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *address})
	check(err)
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	arg := func(i int) string {
		if len(args) <= i {
			fatal(fmt.Errorf("command %q needs more arguments", args[0]))
		}
		return args[i]
	}
	opt := func(i int) string {
		if len(args) > i {
			return args[i]
		}
		return ""
	}
	num := func(i int) int {
		n, err := strconv.Atoi(arg(i))
		check(err)
		return n
	}

	switch args[0] {
	case "worker":
		runWorker(registry, cache, *address)
	case "start":
		in := parking.StartInput{TotalExports: num(2)}
		if opt(3) != "" {
			in.IntervalSeconds = num(3)
		}
		_, err := client.StartFlow(ctx, flow, arg(1), in, dex.StartFlowOptions{})
		check(err)
		fmt.Println("started", arg(1))
	case "export-now":
		check(client.InvokeRPC(ctx, arg(1), flow.RequestExportNow, parking.OperatorRequest{Operator: opt(2)}, nil))
		fmt.Println("export-now accepted")
	case "skip-next":
		check(client.InvokeRPC(ctx, arg(1), flow.RequestSkipNextExport, parking.OperatorRequest{Operator: opt(2)}, nil))
		fmt.Println("skip-next accepted")
	case "retry":
		n := num(2)
		check(client.InvokeRPCWithOptions(ctx, arg(1), flow.RetryFailedExport,
			parking.FailedExportDecision{Export: n, Operator: opt(3)}, nil, parking.DecisionOptions(n)))
		fmt.Println("retry accepted for export", n)
	case "skip":
		n := num(2)
		check(client.InvokeRPCWithOptions(ctx, arg(1), flow.SkipFailedExport,
			parking.FailedExportDecision{Export: n, Operator: opt(3)}, nil, parking.DecisionOptions(n)))
		fmt.Println("skip accepted for export", n)
	case "status":
		printStatus(ctx, client, flow, arg(1))
	case "wait":
		for {
			wctx, wcancel := context.WithTimeout(context.Background(), 2*time.Minute)
			res, err := client.WaitForFlow(wctx, arg(1), dex.WaitForFlowOptions{})
			wcancel()
			var lp *dex.LongPollTimeoutError
			if errors.As(err, &lp) {
				continue
			}
			check(err)
			fmt.Println("agreement ended:", res.Status, res.ErrorMessage)
			return
		}
	default:
		fatal(fmt.Errorf("unknown command %q", args[0]))
	}
}

func printStatus(ctx context.Context, client *dex.Client, flow *parking.ParkingSyncAgreementFlow, id string) {
	var st parking.AgreementStatus
	check(client.InvokeRPC(ctx, id, flow.GetAgreementStatus, nil, &st))
	out, _ := json.MarshalIndent(st, "", "  ")
	fmt.Println(string(out))
}

func runWorker(registry *dex.Registry, cache *blobcache.Cache, address string) {
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	check(err)
	result := make(chan error, 1)
	go func() { result <- worker.Start() }()
	rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	check(worker.WaitPullRegistered(rctx))
	cancel()
	fmt.Println("worker registered with", address)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	select {
	case <-sig:
		sctx, scancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer scancel()
		check(worker.Stop(sctx))
		<-result
	case err := <-result:
		check(err)
	}
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func check(err error) {
	if err != nil {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "error:", err)
	os.Exit(1)
}
