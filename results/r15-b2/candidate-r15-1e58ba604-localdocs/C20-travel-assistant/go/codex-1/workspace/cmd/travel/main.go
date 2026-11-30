package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"google.golang.org/grpc/codes"

	"travel-assistant/travel"
)

const usage = `Usage:
  travelctl worker
  travelctl start EMPLOYEE
  travelctl send EMPLOYEE TEXT [REQUEST_ID]
  travelctl model EMPLOYEE fast|careful [REQUEST_ID]
  travelctl approve EMPLOYEE APPROVAL_ID
  travelctl deny EMPLOYEE APPROVAL_ID
  travelctl stop EMPLOYEE TURN_ID
  travelctl state EMPLOYEE
  travelctl history EMPLOYEE [BEFORE [LIMIT]]
  travelctl watch EMPLOYEE [RESUME_TOKEN]`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help") {
		fmt.Println(usage)
		return nil
	}
	address := environment("DEX_ADDRESS", "127.0.0.1:8801")
	cacheRoot := environment("TRAVEL_CACHE_DIR", ".travel-cache")
	if len(args) == 1 && args[0] == "worker" {
		return runWorker(ctx, address, filepath.Join(cacheRoot, "worker"))
	}
	sizes := map[string][2]int{
		"start": {2, 2}, "send": {3, 4}, "model": {3, 4}, "approve": {3, 3},
		"deny": {3, 3}, "stop": {3, 3}, "state": {2, 2}, "history": {2, 4}, "watch": {2, 3},
	}
	if len(args) < 2 {
		return errors.New(usage)
	}
	limits, ok := sizes[args[0]]
	if !ok || len(args) < limits[0] || len(args) > limits[1] {
		return errors.New(usage)
	}

	employee := args[1]
	if strings.TrimSpace(employee) != employee || employee == "" || len(employee) > 256 {
		return errors.New("employee must be a stable nonempty ID of at most 256 bytes")
	}
	id := fmt.Sprintf("travel-%x", sha256.Sum256([]byte(employee)))

	flow := travel.NewConversationFlow(nil, nil)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(cacheRoot, 0700); err != nil {
		return err
	}
	cacheDir, err := os.MkdirTemp(cacheRoot, "controller-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)
	cache, err := openCache(cacheDir)
	if err != nil {
		return err
	}
	defer cache.Close()
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer client.Close()

	output := json.NewEncoder(os.Stdout)
	if args[0] == "watch" {
		return watch(ctx, client, id, argument(args, 2), output)
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	switch args[0] {
	case "start":
		initial, err := travel.InitialState(employee)
		if err != nil {
			return err
		}
		requestID := "start-" + id
		runID, err := client.StartFlow(ctx, flow, id, nil, dex.StartFlowOptions{
			RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
			IDReusePolicy: dex.IDReuseDisallow, Attributes: []dex.InitialAttributeDef{initial},
		})
		if err != nil {
			return err
		}
		return output.Encode(map[string]string{"flow_id": id, "run_id": runID})
	case "send":
		return action(ctx, client, id, flow.SendMessage, args[2], key("send", argument(args, 3)), output)
	case "model":
		return action(ctx, client, id, flow.ChooseModel, args[2], key("model", argument(args, 3)), output)
	case "approve", "deny":
		return action(ctx, client, id, flow.DecideApproval,
			travel.ApprovalInput{RequestID: args[2], Approved: args[0] == "approve"}, key(args[0], args[2]), output)
	case "stop":
		turn, err := strconv.ParseInt(args[2], 10, 64)
		if err != nil || turn < 1 {
			return errors.New("TURN_ID must be a positive integer from state")
		}
		return action(ctx, client, id, flow.StopAnswer, turn, key("stop", args[2]), output)
	case "state":
		var state travel.Snapshot
		if err := client.InvokeRPC(ctx, id, flow.ReadState, nil, &state); err != nil {
			return err
		}
		return output.Encode(state)
	case "history":
		query, err := historyQuery(args[2:])
		if err != nil {
			return err
		}
		var page travel.HistoryPage
		if err := client.InvokeRPC(ctx, id, flow.ReadHistory, query, &page); err != nil {
			return err
		}
		return output.Encode(page)
	}
	return errors.New(usage)
}

func historyQuery(args []string) (travel.HistoryQuery, error) {
	query := travel.HistoryQuery{Limit: 50}
	if len(args) > 0 {
		before, err := strconv.ParseInt(args[0], 10, 64)
		if err != nil || before < 0 {
			return query, errors.New("BEFORE must be zero or a next_before cursor from a previous page")
		}
		query.Before = before
	}
	if len(args) > 1 {
		limit, err := strconv.Atoi(args[1])
		if err != nil || limit < 1 || limit > 50 {
			return query, errors.New("LIMIT must be between 1 and 50")
		}
		query.Limit = limit
	}
	return query, nil
}

func action(ctx context.Context, client *dex.Client, id string, rpc, input any, requestID string, output *json.Encoder) error {
	var reply travel.ActionReply
	for delay := 20 * time.Millisecond; ; delay = min(delay*2, 500*time.Millisecond) {
		err := client.InvokeRPCWithOptions(ctx, id, rpc, input, &reply, dex.RPCInvokeOptions{RequestID: &requestID})
		if err == nil {
			if err := output.Encode(reply); err != nil {
				return err
			}
			if !reply.Accepted {
				return errors.New(reply.Reason)
			}
			return nil
		}
		var conflict *dex.RPCLockConflictError
		var service *dex.ServiceError
		if !errors.As(err, &conflict) && !(errors.As(err, &service) && service.Code == codes.Unavailable) {
			return fmt.Errorf("request %s: %w", requestID, err)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("request %s: %w", requestID, ctx.Err())
		case <-timer.C:
		}
	}
}

func key(action, supplied string) string {
	if supplied == "" {
		supplied = rand.Text()
	}
	return action + "/" + supplied
}

func watch(ctx context.Context, client *dex.Client, id, token string, output *json.Encoder) error {
	for ctx.Err() == nil {
		var answer travel.LiveAnswer
		poll, cancel := context.WithTimeout(ctx, 20*time.Second)
		message, err := client.ReadStream(poll, id, travel.AnswerStream, token, &answer)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			var longPoll *dex.LongPollTimeoutError
			var requestTimeout *dex.RequestTimeoutError
			if errors.As(err, &longPoll) || errors.As(err, &requestTimeout) || errors.Is(err, context.DeadlineExceeded) {
				continue
			}
			return err
		}
		token = message.ResumeToken
		if err := output.Encode(struct {
			ResumeToken string `json:"resume_token"`
			travel.LiveAnswer
		}{token, answer}); err != nil {
			return err
		}
	}
	return nil
}

func argument(args []string, index int) string {
	if index >= len(args) {
		return ""
	}
	return args[index]
}

func environment(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func openCache(dir string) (*blobcache.Cache, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	return blobcache.New(&blobcache.Config{Dir: dir, MaxBytes: 128 << 20})
}

func runWorker(ctx context.Context, address, cacheDir string) (result error) {
	services, err := travel.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
	if err != nil {
		return err
	}
	archive, err := travel.OpenArchive(ctx, environment("TRAVEL_DB", "travel.db"))
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, archive.Close()) }()
	registry, err := dex.NewRegistry([]dex.Flow{travel.NewConversationFlow(services, archive)})
	if err != nil {
		return err
	}
	cache, err := openCache(cacheDir)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, cache.Close()) }()
	reserved := 4
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 24, ReservedRPCTasks: &reserved},
	})
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err == nil {
		log.Printf("travel worker ready on Dex %s", address)
		select {
		case <-ctx.Done():
		case workerErr := <-done:
			return workerErr
		}
	}
	drain, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	stopErr := worker.Stop(drain)
	select {
	case workerErr := <-done:
		return errors.Join(err, stopErr, workerErr)
	case <-drain.Done():
		return errors.Join(err, stopErr, drain.Err())
	}
}
