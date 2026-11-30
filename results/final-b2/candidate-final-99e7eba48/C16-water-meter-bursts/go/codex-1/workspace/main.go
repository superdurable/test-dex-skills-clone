package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func isMissing(err error, target **dex.AttributeNotFoundError) bool { return errors.As(err, target) }
func id(r Reading) string {
	h := sha256.Sum256([]byte(r.MeterID))
	return "meter-" + hex.EncodeToString(h[:])
}
func main() {
	addr := os.Getenv("DEX_ADDRESS")
	if addr == "" {
		addr = "localhost:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: "./.cache", MaxBytes: 1 << 28})
	if err != nil {
		log.Fatal(err)
	}
	defer cache.Close()
	f := &MeterFlow{}
	reg, err := dex.NewRegistry([]dex.Flow{f})
	if err != nil {
		log.Fatal(err)
	}
	client, err := dex.NewClient(reg, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		log.Fatal(err)
	}
	defer client.Close()
	worker, err := dex.NewWorker(reg, cache, dex.WorkerOptions{FlowServiceAddress: addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 64}})
	if err != nil {
		log.Fatal(err)
	}
	go func() {
		if err := worker.Start(); err != nil {
			log.Print(err)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		log.Fatal(err)
	}
	http.HandleFunc("/reading", func(w http.ResponseWriter, req *http.Request) {
		if req.Method != "POST" {
			http.Error(w, "POST required", 405)
			return
		}
		var r Reading
		if err := json.NewDecoder(req.Body).Decode(&r); err != nil || r.MeterID == "" || r.Volume < 0 {
			http.Error(w, "invalid reading", 400)
			return
		}
		ctx, cancel := context.WithTimeout(req.Context(), 2*time.Minute)
		defer cancel()
		if err := submit(ctx, client, f, r); err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	http.HandleFunc("/state", func(w http.ResponseWriter, req *http.Request) {
		meter := req.URL.Query().Get("meter_id")
		if meter == "" {
			http.Error(w, "meter_id required", 400)
			return
		}
		ctx, cancel := context.WithTimeout(req.Context(), 5*time.Second)
		defer cancel()
		var p Progress
		flowID := id(Reading{MeterID: meter})
		_, err := client.GetAttributes(ctx, flowID, dex.ReadAttribute(progress, &p))
		if err != nil {
			http.Error(w, err.Error(), 404)
			return
		}
		info, err := client.DescribeFlow(ctx, flowID)
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		json.NewEncoder(w).Encode(struct {
			Progress Progress `json:"progress"`
			Status   string   `json:"status"`
			RunID    string   `json:"run_id"`
		}{p, info.Status.String(), info.RunID})
	})
	log.Print("controller listening on :8080")
	log.Fatal(http.ListenAndServe(":8080", nil))
}
func submit(ctx context.Context, c *dex.Client, f *MeterFlow, r Reading) error {
	flowID := id(r)
	requestID := "reading-" + strconv.FormatInt(r.Sequence, 10)
	for {
		_, err := c.StartFlow(ctx, f, flowID, &r, dex.StartFlowOptions{IDReusePolicy: dex.IDReuseAllowIfNotRunning, RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}})
		var already *dex.FlowAlreadyStartedError
		if errors.As(err, &already) {
			err = c.InvokeRPCWithOptions(ctx, flowID, f.SubmitReading, r, nil, dex.RPCInvokeOptions{RequestID: &requestID})
			var inactive *dex.FlowNotActiveOrNotFoundError
			var closing *dex.FlowClosingError
			if errors.As(err, &inactive) || errors.As(err, &closing) {
				continue
			}
		}
		if err != nil {
			return err
		}
		for {
			var p Progress
			_, err = c.GetAttributes(ctx, flowID, dex.ReadAttribute(progress, &p))
			if err != nil {
				return err
			}
			if p.HasLast && p.LastSequence == r.Sequence {
				return nil
			}
			info, err := c.DescribeFlow(ctx, flowID)
			if err != nil {
				return err
			}
			if info.Status != dex.FlowRunning {
				if info.Status != dex.FlowCompleted {
					return fmt.Errorf("meter flow %s ended with %s", flowID, info.Status)
				}
				break
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
}
