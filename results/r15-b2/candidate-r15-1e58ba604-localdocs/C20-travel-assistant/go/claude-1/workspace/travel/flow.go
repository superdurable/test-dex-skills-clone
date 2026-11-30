package travel

import "github.com/superdurable/dex/sdk-go/dex"

// TravelAssistantFlow is one employee's conversation. It runs for years: it
// has no Flow timeout and never completes by itself.
//
// Answer loop (one turn at a time, queued messages stay in a Channel):
//
//	AwaitUserMessage -> CallModel -> CommitModelResult
//	   text            -> finish turn -> (Summarize ->) AwaitUserMessage
//	   read tool       -> RunReadTool -> CommitToolResult -> CallModel ...
//	   booking/cancel  -> waits for the DecideApproval RPC (no Step runs)
//	                      approve -> BookFlight/CancelBooking -> CommitToolResult
//	                      reject  -> CommitToolResult
//	Stop RPC cancels only CallModel and RunReadTool; a started booking or
//	cancellation always finishes and its result is committed.
type TravelAssistantFlow struct {
	dex.FlowDefaults
	svc *Services
}

func NewTravelAssistantFlow(svc *Services) *TravelAssistantFlow {
	return &TravelAssistantFlow{svc: svc}
}

func (f *TravelAssistantFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(StartConversation{}),
		dex.DefineStep(AwaitUserMessage{}),
		dex.DefineStep(CallModel{svc: f.svc}),
		dex.DefineStep(ModelFailed{}),
		dex.DefineStep(CommitModelResult{}),
		dex.DefineStep(RunReadTool{svc: f.svc}),
		dex.DefineStep(BookFlight{svc: f.svc}),
		dex.DefineStep(CancelBooking{svc: f.svc}),
		dex.DefineStep(ToolFailed{}),
		dex.DefineStep(CommitToolResult{}),
		dex.DefineStep(ResolveStoppedTurn{}),
		dex.DefineStep(Summarize{svc: f.svc}),
		dex.DefineStep(CommitSummary{}),
	}
}

func (*TravelAssistantFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ConversationAttr, RecentAttr, ArchiveMap, ModelChoiceAttr},
		Channels:   []dex.ChannelDef{UserMessages},
		Streams:    []dex.StreamDef{AnswerStream},
	}
}

func (f *TravelAssistantFlow) GetRPCs() []dex.RPCDef {
	lock := []dex.AttributeLock{dex.LockAttribute(ConversationAttr)}
	return []dex.RPCDef{
		dex.DefineRPC(f.SendMessage, nil),
		dex.DefineRPC(f.StopAnswer, &dex.RPCOptions{LockAttributes: lock}),
		dex.DefineRPC(f.DecideApproval, &dex.RPCOptions{LockAttributes: lock}),
		dex.DefineRPC(f.SetModel, nil),
		dex.DefineRPC(f.GetSnapshot, &dex.RPCOptions{LoadChannels: []dex.ChannelDef{UserMessages}}),
	}
}
