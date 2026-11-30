package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"parking"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	if len(os.Args) < 2 {
		return fmt.Errorf("usage: parking serve | start ID COUNT | now ID | skip-next ID | retry ID EXPORT | skip-failed ID EXPORT | state ID")
	}
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	flow := &parking.AgreementFlow{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: "./.cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer client.Close()
	if os.Args[1] == "serve" {
		worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
		if err != nil {
			return err
		}
		result := make(chan error, 1)
		go func() { result <- worker.Start() }()
		ready, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		err = worker.WaitPullRegistered(ready)
		cancel()
		if err != nil {
			return err
		}
		fmt.Println("worker ready")
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		<-ctx.Done()
		drain, done := context.WithTimeout(context.Background(), 30*time.Second)
		defer done()
		err = worker.Stop(drain)
		return errors.Join(err, <-result)
	}
	if len(os.Args) < 3 {
		return fmt.Errorf("missing agreement ID")
	}
	id := os.Args[2]
	c := parking.Controller{Client: client, Flow: flow}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	switch os.Args[1] {
	case "start":
		if len(os.Args) != 4 {
			return fmt.Errorf("start needs COUNT")
		}
		n, e := strconv.Atoi(os.Args[3])
		if e != nil {
			return e
		}
		run, e := c.Start(ctx, id, n)
		if e == nil {
			fmt.Println(run)
		}
		return e
	case "now":
		return c.ExportNow(ctx, id)
	case "skip-next":
		return c.SkipNext(ctx, id)
	case "retry", "skip-failed":
		if len(os.Args) != 4 {
			return fmt.Errorf("decision needs EXPORT")
		}
		n, e := strconv.Atoi(os.Args[3])
		if e != nil {
			return e
		}
		if os.Args[1] == "retry" {
			return c.RetryExport(ctx, id, n)
		}
		return c.SkipFailedExport(ctx, id, n)
	case "state":
		s, e := c.ReadState(ctx, id)
		if e == nil {
			fmt.Printf("%+v\n", s)
		}
		return e
	default:
		return fmt.Errorf("unknown command %q", os.Args[1])
	}
}
