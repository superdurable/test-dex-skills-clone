package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"watermeter/controller"
	"watermeter/meter"
)

func main() {
	dexAddress := flag.String("dex", "127.0.0.1:8801", "Dex gRPC address")
	listenAddress := flag.String("listen", "127.0.0.1:8080", "controller HTTP address")
	cacheDir := flag.String("cache-dir", ".watermeter-cache", "Dex blob cache directory")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *dexAddress, *listenAddress, *cacheDir); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(ctx context.Context, dexAddress, listenAddress, cacheDir string) (returnErr error) {
	services, err := meter.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	flow := meter.NewFlow(services)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer func() { returnErr = errors.Join(returnErr, cache.Close()) }()
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return err
	}
	defer func() { returnErr = errors.Join(returnErr, client.Close()) }()

	reservedRPCs := 8
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull: &dex.PullWorkerOptions{
			MaxConcurrentTasks: 64,
			ReservedRPCTasks:   &reservedRPCs,
		},
	})
	if err != nil {
		return err
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		returnErr = errors.Join(returnErr, worker.Stop(drain))
		select {
		case err := <-workerResult:
			returnErr = errors.Join(returnErr, err)
		case <-drain.Done():
			returnErr = errors.Join(returnErr, drain.Err())
		}
	}()

	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err != nil {
		return err
	}
	server := &http.Server{
		Addr: listenAddress, Handler: controller.New(client, flow),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		IdleTimeout:       time.Minute,
	}
	httpResult := make(chan error, 1)
	go func() { httpResult <- server.ListenAndServe() }()
	log.Printf("water meter controller listening on %s", listenAddress)
	select {
	case err := <-httpResult:
		return err
	case err := <-workerResult:
		workerResult <- nil
		return errors.Join(err, server.Close())
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		defer cancel()
		return errors.Join(server.Shutdown(drain), server.Close())
	}
}
