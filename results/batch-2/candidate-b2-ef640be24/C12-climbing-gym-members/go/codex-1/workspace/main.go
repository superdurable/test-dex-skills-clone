package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type command struct {
	Action          string    `json:"action"`
	Gym             string    `json:"gym"`
	Card            string    `json:"card"`
	Member          Member    `json:"member"`
	ExpectedVersion uint64    `json:"expectedVersion"`
	Time            time.Time `json:"time"`
	Token           string    `json:"token"`
}
type controller struct {
	client *dex.Client
	flow   *GymFlow
}

func (c controller) run(ctx context.Context, q command) (any, error) {
	if q.Gym == "" {
		return nil, fmt.Errorf("gym required")
	}
	id := "gym-" + q.Gym
	switch q.Action {
	case "open":
		a, e := dex.InitialAttribute(logState, LogState{Next: 1})
		if e != nil {
			return nil, e
		}
		b, e := dex.InitialAttributeMapValue(chunks, "current", Chunk{Entries: []CheckIn{}})
		if e != nil {
			return nil, e
		}
		z, e := dex.InitialAttribute(closing, false)
		if e != nil {
			return nil, e
		}
		request := "open:" + id
		return c.client.StartFlow(ctx, c.flow, id, nil, dex.StartFlowOptions{Attributes: []dex.InitialAttributeDef{a, b, z}, RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
	case "save":
		_, part, e := cardKey(q.Member.Card)
		if e != nil {
			return nil, e
		}
		var out Member
		e = c.client.InvokeRPCWithOptions(ctx, id, c.flow.SaveMember, MemberUpdate{q.Member, q.ExpectedVersion}, &out, dex.RPCInvokeOptions{LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(members, part)}, LoadAttributeMapInstances: []dex.AttributeMapLoad{members.Load(part)}})
		return out, e
	case "get":
		_, part, e := cardKey(q.Card)
		if e != nil {
			return nil, e
		}
		var out Member
		e = c.client.InvokeRPCWithOptions(ctx, id, c.flow.GetMember, q.Card, &out, dex.RPCInvokeOptions{LoadAttributeMapInstances: []dex.AttributeMapLoad{members.Load(part)}})
		return out, e
	case "checkin":
		var out dex.None
		e := c.client.InvokeRPC(ctx, id, c.flow.CheckIn, CheckIn{Card: q.Card, Time: q.Time}, &out)
		return "queued", e
	case "page":
		var upper uint64
		var e error
		if q.Token == "" {
			e = c.client.InvokeRPC(ctx, id, c.flow.GetHead, nil, &upper)
		} else {
			upper, e = strconv.ParseUint(q.Token, 10, 64)

		}
		if e != nil {
			return nil, e
		}
		loads := []dex.AttributeMapLoad{chunks.Load("current")}
		if upper > 0 {
			loads = append(loads, chunks.Load(chunkKey(upper)))
			if upper > pageSize {
				low := upper - pageSize + 1
				if chunkKey(low) != chunkKey(upper) {
					loads = append(loads, chunks.Load(chunkKey(low)))
				}
			}
		}
		var out Page
		e = c.client.InvokeRPCWithOptions(ctx, id, c.flow.GetPage, upper, &out, dex.RPCInvokeOptions{LoadAttributeMapInstances: loads})
		return out, e
	case "close":
		var out dex.None
		e := c.client.InvokeRPC(ctx, id, c.flow.CloseGym, nil, &out)
		return "closing", e
	default:
		return nil, fmt.Errorf("unknown action")
	}
}
func main() {
	addr := os.Getenv("DEX_ADDRESS")
	if addr == "" {
		addr = "127.0.0.1:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".dex-cache", MaxBytes: 1 << 30})
	if err != nil {
		panic(err)
	}
	defer cache.Close()
	flow := &GymFlow{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		panic(err)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		panic(err)
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
	if err != nil {
		panic(err)
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	err = worker.WaitPullRegistered(ctx)
	cancel()
	if err != nil {
		panic(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = worker.Stop(ctx)
		<-done
	}()
	c := controller{client, flow}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var q command
		err := json.Unmarshal(scanner.Bytes(), &q)
		var result any
		if err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			result, err = c.run(ctx, q)
			cancel()
		}
		response := map[string]any{"result": result}
		if err != nil {
			response["error"] = err.Error()
		}
		data, _ := json.Marshal(response)
		fmt.Println(string(data))
	}
	if err := scanner.Err(); err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
}
