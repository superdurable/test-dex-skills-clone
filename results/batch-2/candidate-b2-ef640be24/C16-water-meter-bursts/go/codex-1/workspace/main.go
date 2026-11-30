package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type command struct {
	Action  string  `json:"action"`
	Reading Reading `json:"reading"`
	MeterID string  `json:"meterId"`
}

func flowID(m string) string {
	h := sha256.Sum256([]byte(m))
	return "meter-" + hex.EncodeToString(h[:])
}
func submit(ctx context.Context, c *dex.Client, f *MeterFlow, r Reading) error {
	if r.MeterID == "" || r.Sequence < 0 || r.Volume < 0 {
		return errors.New("invalid reading")
	}
	id := flowID(r.MeterID)
	requestID := fmt.Sprintf("reading/%d", r.Sequence)
	for {
		_, err := c.StartFlow(ctx, f, id, &r, dex.StartFlowOptions{RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseAllowIfNotRunning})
		if err == nil {
			return nil
		}
		var exists *dex.FlowAlreadyStartedError
		if !errors.As(err, &exists) {
			return err
		}
		rpcID := requestID + "/submit"
		err = c.InvokeRPCWithOptions(ctx, id, f.SubmitReading, r, nil, dex.RPCInvokeOptions{RequestID: &rpcID})
		if err == nil {
			return nil
		}
		var closed *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if !errors.As(err, &closed) && !errors.As(err, &closing) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}
func main() {
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".dex-cache", MaxBytes: 1 << 28})
	if err != nil {
		panic(err)
	}
	defer cache.Close()
	flow := &MeterFlow{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		panic(err)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		panic(err)
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 32}})
	if err != nil {
		panic(err)
	}
	workerDone := make(chan error, 1)
	go func() { workerDone <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	err = worker.WaitPullRegistered(ctx)
	cancel()
	if err != nil {
		panic(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = worker.Stop(ctx)
		<-workerDone
	}()
	signalCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	scanner := bufio.NewScanner(os.Stdin)
	encoder := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var cmd command
		if err := json.Unmarshal(scanner.Bytes(), &cmd); err != nil {
			_ = encoder.Encode(map[string]any{"error": err.Error()})
			continue
		}
		ctx, cancel := context.WithTimeout(signalCtx, 30*time.Second)
		switch cmd.Action {
		case "submit":
			err = submit(ctx, client, flow, cmd.Reading)
		case "state":
			var n int64
			_, err = client.GetAttributes(ctx, flowID(cmd.MeterID), dex.ReadAttribute(completed, &n))
			if err == nil {
				_ = encoder.Encode(map[string]any{"completed": n})
			}
		default:
			err = errors.New("action must be submit or state")
		}
		cancel()
		if err != nil {
			_ = encoder.Encode(map[string]any{"error": err.Error()})
		} else if cmd.Action == "submit" {
			_ = encoder.Encode(map[string]any{"accepted": true})
		}
	}
	if err := scanner.Err(); err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
}
