package gym

import (
	"context"
	"fmt"
	"github.com/superdurable/dex/sdk-go/dex"
	"strconv"
)

type Controller struct {
	Client *dex.Client
	Flow   *GymFlow
}

func (c Controller) Open(ctx context.Context, id, request string) error {
	if id == "" || request == "" {
		return fmt.Errorf("gym and request IDs required")
	}
	state, e := dex.InitialAttribute(State, LogState{Next: 1})
	if e != nil {
		return e
	}
	chunk, e := dex.InitialAttributeMapValue(Chunks, "current", Chunk{Entries: []CheckIn{}})
	if e != nil {
		return e
	}
	_, e = c.Client.StartFlow(ctx, c.Flow, id, false, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow, Attributes: []dex.InitialAttributeDef{state, chunk}})
	return e
}
func (c Controller) Change(ctx context.Context, id string, in MemberChange) (MemberResult, error) {
	p, e := Partition(in.Card)
	if e != nil {
		return MemberResult{}, e
	}
	var out MemberResult
	e = c.Client.InvokeRPCWithOptions(ctx, id, c.Flow.ChangeMember, in, &out, dex.RPCInvokeOptions{LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(Members, p)}, LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(p)}})
	return out, e
}
func (c Controller) Member(ctx context.Context, id, card string) (MemberResult, error) {
	p, e := Partition(card)
	if e != nil {
		return MemberResult{}, e
	}
	var out MemberResult
	e = c.Client.InvokeRPCWithOptions(ctx, id, c.Flow.GetMember, card, &out, dex.RPCInvokeOptions{LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(p)}})
	return out, e
}
func (c Controller) CheckIn(ctx context.Context, id string, in CheckIn) error {
	return c.Client.InvokeRPC(ctx, id, c.Flow.CheckIn, in, nil)
}
func (c Controller) Close(ctx context.Context, id string) error {
	return c.Client.InvokeRPC(ctx, id, c.Flow.Close, nil, nil)
}
func (c Controller) Page(ctx context.Context, id, token string) (Page, error) {
	if token == "" {
		var s LogState
		if e := c.Client.InvokeRPC(ctx, id, c.Flow.GetLogState, nil, &s); e != nil {
			return Page{}, e
		}
		if s.Next == 1 {
			return Page{Entries: []CheckIn{}}, nil
		}
		token = strconv.FormatUint(s.Next-1, 10)
	}
	n, e := strconv.ParseUint(token, 10, 64)
	if e != nil || n == 0 {
		return Page{}, fmt.Errorf("invalid token")
	}
	low := uint64(1)
	if n > PageSize {
		low = n - PageSize + 1
	}
	keys := []string{"current", ChunkKey(n)}
	if ChunkKey(low) != ChunkKey(n) {
		keys = append(keys, ChunkKey(low))
	}
	loads := make([]dex.AttributeMapLoad, 0, len(keys))
	for _, k := range keys {
		loads = append(loads, Chunks.Load(k))
	}
	var out Page
	e = c.Client.InvokeRPCWithOptions(ctx, id, c.Flow.GetPage, token, &out, dex.RPCInvokeOptions{LoadAttributeMapInstances: loads})
	return out, e
}
