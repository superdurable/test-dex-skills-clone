// Command controller is a minimal controller for the meter readings process. It starts the Worker,
// plays the meter gateway (user action: submit a reading, including a burst and a resend), and reads
// the progress state that operators see. External services are replaced by fixed-result functions.
//
//	dexcli dev                                  # in another terminal
//	go run ./cmd/controller [-server 127.0.0.1:8801] [-meter meter-1] [-burst 50]
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"meterreadings/meter"
)

// Fixed-result stand-ins for the consumption service and the leak detection service.
type fixedConsumption struct{}

func (fixedConsumption) AddReading(_ context.Context, reference, _ string, _ float64) error {
	log.Printf("consumption: added %s", reference)
	time.Sleep(50 * time.Millisecond) // lets the progress be observed
	return nil
}

type fixedLeakDetection struct{}

func (fixedLeakDetection) CheckReading(_ context.Context, reference, _ string, _ float64) error {
	log.Printf("leak check: %s ok", reference)
	return nil
}

func main() {
	server := flag.String("server", "127.0.0.1:8801", "Dex server address")
	meterID := flag.String("meter", "meter-1", "meter ID")
	burst := flag.Int("burst", 50, "readings sent at once")
	flag.Parse()
	if err := run(*server, *meterID, *burst); err != nil {
		log.Fatal(err)
	}
}

func run(server, meterID string, burst int) error {
	cacheDir, err := os.MkdirTemp("", "meter-cache-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	flow := meter.NewMeterReadingsFlow(fixedConsumption{}, fixedLeakDetection{})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: server})
	if err != nil {
		return errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: server,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return errors.Join(err, client.Close(), cache.Close())
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return errors.Join(err, worker.Stop(context.Background()), client.Close(), cache.Close())
	}

	runErr := playGateway(ctx, client, flow, meterID, burst)

	// Shutdown order: Worker drains, then Client and cache close.
	drain, drainCancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer drainCancel()
	stopErr := worker.Stop(drain)
	select {
	case err := <-workerResult:
		stopErr = errors.Join(stopErr, err)
	case <-drain.Done():
	}
	return errors.Join(runErr, stopErr, client.Close(), cache.Close())
}

// submit is one user action: the gateway hands a reading to the controller.
func submit(ctx context.Context, client *dex.Client, flow *meter.MeterReadingsFlow, reading meter.Reading) error {
	call, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return meter.SubmitReading(call, client, flow, reading)
}

// readProgress is the operator read of the state.
func readProgress(ctx context.Context, client *dex.Client, flow *meter.MeterReadingsFlow, meterID string) (meter.MeterProgress, error) {
	call, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var progress meter.MeterProgress
	err := client.InvokeRPC(call, meter.FlowID(meterID), flow.GetMeterProgress, nil, &progress)
	return progress, err
}

func playGateway(ctx context.Context, client *dex.Client, flow *meter.MeterReadingsFlow, meterID string, burst int) error {
	// The meter reconnects and sends a burst; reading 3 is sent twice (network error resend).
	for sequence := int64(1); sequence <= int64(burst); sequence++ {
		reading := meter.Reading{MeterID: meterID, Sequence: sequence, Volume: 0.5 + float64(sequence)}
		if err := submit(ctx, client, flow, reading); err != nil {
			return fmt.Errorf("submit %s: %w", reading.Reference(), err)
		}
		if sequence == 3 {
			if err := submit(ctx, client, flow, reading); err != nil {
				return fmt.Errorf("resubmit %s: %w", reading.Reference(), err)
			}
		}
	}
	log.Printf("burst of %d accepted", burst)

	// Watch the progress until the run closes (nothing left running for the meter).
	for {
		progress, err := readProgress(ctx, client, flow, meterID)
		if err != nil {
			return err
		}
		info, err := client.DescribeFlow(ctx, meter.FlowID(meterID))
		if err != nil {
			return err
		}
		if info.Status != dex.FlowRunning {
			log.Printf("meter %s: run closed (%v) with done=%d; nothing is running for it", meterID, info.Status, progress.Done)
			return nil
		}
		log.Printf("meter %s: done=%d waiting=%d lastSequence=%d", meterID, progress.Done, progress.Waiting, progress.LastSequence)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}
