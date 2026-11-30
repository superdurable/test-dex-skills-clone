package travelassistant

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// TravelAssistantController is the application boundary for the employee's chat screen.
type TravelAssistantController struct {
	client *dex.Client
	flow   *TravelAssistantFlow
}

// NewTravelAssistantController returns a controller over an existing Client.
func NewTravelAssistantController(client *dex.Client, flow *TravelAssistantFlow) *TravelAssistantController {
	return &TravelAssistantController{client: client, flow: flow}
}

// ConversationFlowID returns the Flow ID of the employee's one conversation.
func ConversationFlowID(employeeID string) string {
	return "travel-assistant-" + employeeID
}

// OpenConversation starts the employee's conversation once; it has no Flow timeout.
func (controller *TravelAssistantController) OpenConversation(ctx context.Context, employeeID string) (string, error) {
	flowID := ConversationFlowID(employeeID)
	requestID := "open-" + flowID
	_, err := controller.client.StartFlow(ctx, controller.flow, flowID, nil, dex.StartFlowOptions{
		RequestID:      &requestID,
		IDReusePolicy:  dex.IDReuseDisallow,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	return flowID, err
}

// SendMessage queues a message; it is answered after the current answer, in the order sent.
func (controller *TravelAssistantController) SendMessage(ctx context.Context, employeeID, text string) (bool, error) {
	var isQueued bool
	err := controller.client.InvokeRPC(ctx, ConversationFlowID(employeeID), controller.flow.SendUserMessage,
		UserMessage{Text: text}, &isQueued)
	return isQueued, err
}

// DecideToolCall approves or rejects the booking or cancellation with this call ID.
func (controller *TravelAssistantController) DecideToolCall(ctx context.Context, employeeID, callID string, isApproved bool) (bool, error) {
	var isAccepted bool
	err := controller.invokeWithLockRetry(ctx, func() error {
		return controller.client.InvokeRPC(ctx, ConversationFlowID(employeeID), controller.flow.DecideToolCall,
			ToolCallDecision{CallID: callID, IsApproved: isApproved}, &isAccepted)
	})
	return isAccepted, err
}

// StopAnswer presses Stop; it returns false when no answer is running.
func (controller *TravelAssistantController) StopAnswer(ctx context.Context, employeeID string) (bool, error) {
	var isStopped bool
	err := controller.invokeWithLockRetry(ctx, func() error {
		return controller.client.InvokeRPC(ctx, ConversationFlowID(employeeID), controller.flow.StopCurrentTurn,
			nil, &isStopped)
	})
	return isStopped, err
}

// SwitchModel selects the fast or the careful model for the next answer.
func (controller *TravelAssistantController) SwitchModel(ctx context.Context, employeeID, modelChoice string) error {
	var isSet bool
	return controller.client.InvokeRPC(ctx, ConversationFlowID(employeeID), controller.flow.SetModelChoice, modelChoice, &isSet)
}

// ReadHistoryPage reads one saved page; it loads only the archived chunk that the token names.
func (controller *TravelAssistantController) ReadHistoryPage(ctx context.Context, employeeID, pageToken string) (HistoryPage, error) {
	chunkKey, err := ValidateHistoryPageToken(pageToken)
	if err != nil {
		return HistoryPage{}, err
	}
	var page HistoryPage
	err = controller.client.InvokeRPCWithOptions(ctx, ConversationFlowID(employeeID), controller.flow.GetHistoryPage,
		HistoryPageRequest{PageToken: chunkKey}, &page,
		dex.RPCInvokeOptions{LoadAttributeMapInstances: []dex.AttributeMapLoad{ConversationMessages.Load(chunkKey)}})
	return page, err
}

// ReadSnapshot returns the saved history, the waiting approval, and queued messages after a reload.
func (controller *TravelAssistantController) ReadSnapshot(ctx context.Context, employeeID string) (ConversationSnapshot, error) {
	var snapshot ConversationSnapshot
	err := controller.client.InvokeRPC(ctx, ConversationFlowID(employeeID), controller.flow.GetConversationSnapshot,
		nil, &snapshot)
	return snapshot, err
}

// ReadAnswerText reads the next piece of the answer being written, from a resume token.
// The Stream is best effort; the committed messages in the snapshot are the record.
func (controller *TravelAssistantController) ReadAnswerText(ctx context.Context, employeeID, resumeToken string) (string, string, error) {
	var text string
	message, err := controller.client.ReadStream(ctx, ConversationFlowID(employeeID), AnswerText, resumeToken, &text)
	if err != nil {
		return "", resumeToken, err
	}
	return text, message.ResumeToken, nil
}

// invokeWithLockRetry retries an RPC that lost a lock race with a short turn-state Step.
func (controller *TravelAssistantController) invokeWithLockRetry(ctx context.Context, invoke func() error) error {
	var err error
	for attempt := 0; attempt < 5; attempt++ {
		err = invoke()
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(attempt+1) * 200 * time.Millisecond):
		}
	}
	return err
}

// RunTravelAssistantDemo walks through every user action once.
func (controller *TravelAssistantController) RunTravelAssistantDemo(ctx context.Context, employeeID string) error {
	if _, err := controller.OpenConversation(ctx, employeeID); err != nil {
		return err
	}
	if err := controller.SwitchModel(ctx, employeeID, ModelChoiceCareful); err != nil {
		return err
	}
	if _, err := controller.SendMessage(ctx, employeeID, "Book me a flight to New York next Monday."); err != nil {
		return err
	}
	if _, err := controller.SendMessage(ctx, employeeID, "Also, what is the hotel limit?"); err != nil {
		return err
	}
	if _, _, err := controller.ReadAnswerText(ctx, employeeID, ""); err != nil {
		return err
	}
	snapshot, err := controller.ReadSnapshot(ctx, employeeID)
	if err != nil {
		return err
	}
	if snapshot.PendingApproval != nil {
		if _, err := controller.DecideToolCall(ctx, employeeID, snapshot.PendingApproval.CallID, true); err != nil {
			return err
		}
	}
	if _, err := controller.StopAnswer(ctx, employeeID); err != nil {
		return err
	}
	page, err := controller.ReadHistoryPage(ctx, employeeID, "")
	for err == nil && page.NextPageToken != "" {
		page, err = controller.ReadHistoryPage(ctx, employeeID, page.NextPageToken)
	}
	return err
}

// OpenTravelAssistantController builds the Flow, its Registry, a blob cache, and a Client.
func OpenTravelAssistantController() (*TravelAssistantController, func() error, error) {
	flow := NewTravelAssistantFlow(FakeTravelLanguageModel{}, FakeTravelServices{})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, nil, err
	}
	directory := ".dex-blob-cache/travel-assistant"
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: directory, MaxBytes: 1 << 28})
	if err != nil {
		return nil, nil, err
	}
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, nil, errors.Join(err, cache.Close())
	}
	closeAll := func() error { return errors.Join(client.Close(), cache.Close()) }
	return NewTravelAssistantController(client, flow), closeAll, nil
}
