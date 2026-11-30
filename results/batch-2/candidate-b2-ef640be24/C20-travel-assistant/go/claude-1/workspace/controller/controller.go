// Package controller is the thin boundary between employees and the Flow:
// it starts the conversation, triggers every user action, and reads state.
// The employee ID comes from the caller's authenticated identity and is the
// only input to the Flow ID, so an employee can only reach their own
// conversation.
package controller

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"travelassistant/travel"
)

type Controller struct {
	client *dex.Client
	flow   *travel.TravelConversationFlow
}

func New(app *travel.Application) *Controller {
	return &Controller{client: app.Client, flow: app.Flow}
}

var ErrInvalidEmployee = errors.New("invalid employee id")

func flowID(employeeID string) (string, error) {
	if !travel.ValidEmployeeID(employeeID) {
		return "", ErrInvalidEmployee
	}
	return travel.ConversationFlowID(employeeID), nil
}

// StartConversation is idempotent: the same employee always gets the same run.
func (c *Controller) StartConversation(ctx context.Context, employeeID string) error {
	id, err := flowID(employeeID)
	if err != nil {
		return err
	}
	requestID := "start-" + id
	_, err = c.client.StartFlow(ctx, c.flow, id, travel.StartInput{EmployeeID: employeeID}, dex.StartFlowOptions{
		RequestID:      &requestID,
		IDReusePolicy:  dex.IDReuseDisallow,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	return err
}

// invoke retries only a lock conflict, with the same request ID so a repeat
// of a call that did commit is applied once.
func invoke[OUT any](ctx context.Context, c *Controller, employeeID, requestID string, rpc any, input any, options dex.RPCInvokeOptions) (OUT, error) {
	var out OUT
	id, err := flowID(employeeID)
	if err != nil {
		return out, err
	}
	if requestID != "" {
		options.RequestID = &requestID
	}
	for attempt := 0; ; attempt++ {
		err = c.client.InvokeRPCWithOptions(ctx, id, rpc, input, &out, options)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) || attempt >= 5 {
			return out, err
		}
		select {
		case <-ctx.Done():
			return out, ctx.Err()
		case <-time.After(time.Duration(attempt+1) * 50 * time.Millisecond):
		}
	}
}

// SendMessage queues a message; it is answered after earlier ones. messageID
// is chosen by the caller so a retried send is applied once.
func (c *Controller) SendMessage(ctx context.Context, employeeID, messageID, text string) (travel.SendMessageResult, error) {
	return invoke[travel.SendMessageResult](ctx, c, employeeID, "send-"+messageID, c.flow.SendMessage,
		travel.SendMessageInput{MessageID: messageID, Text: text}, dex.RPCInvokeOptions{})
}

// Stop ends the answer identified by turnID (from the snapshot).
func (c *Controller) Stop(ctx context.Context, employeeID, turnID string) (travel.StopResult, error) {
	return invoke[travel.StopResult](ctx, c, employeeID, "stop-"+turnID, c.flow.StopAnswer,
		travel.StopInput{TurnID: turnID}, dex.RPCInvokeOptions{})
}

// Decide approves or declines the exact request shown in the snapshot.
func (c *Controller) Decide(ctx context.Context, employeeID, callID, requestDigest string, approved bool) (travel.DecideApprovalResult, error) {
	return invoke[travel.DecideApprovalResult](ctx, c, employeeID, fmt.Sprintf("decide-%s-%s-%t", callID, requestDigest, approved), c.flow.DecideApproval,
		travel.DecideApprovalInput{CallID: callID, RequestDigest: requestDigest, Approved: approved}, dex.RPCInvokeOptions{})
}

// SetModel picks "fast" or "careful" for the next answer.
func (c *Controller) SetModel(ctx context.Context, employeeID, model string) (travel.SetModelResult, error) {
	return invoke[travel.SetModelResult](ctx, c, employeeID, "", c.flow.SetModelPreference,
		travel.SetModelInput{Model: model}, dex.RPCInvokeOptions{})
}

// Snapshot is what a screen loads after a reload: newest history page,
// the answer state with any waiting approval, queued messages.
func (c *Controller) Snapshot(ctx context.Context, employeeID string) (travel.Snapshot, error) {
	return invoke[travel.Snapshot](ctx, c, employeeID, "", c.flow.GetSnapshot,
		nil, dex.RPCInvokeOptions{})
}

// HistoryPage reads one older page ("current" or a token from OlderPage).
func (c *Controller) HistoryPage(ctx context.Context, employeeID, token string) (travel.HistoryPage, error) {
	options, err := travel.HistoryPageLoad(token)
	if err != nil {
		return travel.HistoryPage{}, err
	}
	return invoke[travel.HistoryPage](ctx, c, employeeID, "", c.flow.GetHistoryPage,
		token, options)
}

// ReadAnswer returns the next piece of live answer text after resumeToken
// (empty = from the retained start). Best effort: after a gap, reload the
// snapshot. It returns timedOut=true when nothing arrived within the wait.
func (c *Controller) ReadAnswer(ctx context.Context, employeeID, resumeToken string) (text, next string, timedOut bool, err error) {
	id, err := flowID(employeeID)
	if err != nil {
		return "", "", false, err
	}
	var chunk string
	message, err := c.client.ReadStream(ctx, id, travel.AnswerText, resumeToken, &chunk)
	if err != nil {
		var poll *dex.LongPollTimeoutError
		if errors.As(err, &poll) {
			return "", resumeToken, true, nil
		}
		return "", resumeToken, false, err
	}
	return chunk, message.ResumeToken, false, nil
}

// ReadEvents is like ReadAnswer for turn lifecycle events.
func (c *Controller) ReadEvents(ctx context.Context, employeeID, resumeToken string) (event travel.TurnEvent, next string, timedOut bool, err error) {
	id, err := flowID(employeeID)
	if err != nil {
		return event, "", false, err
	}
	message, err := c.client.ReadStream(ctx, id, travel.TurnEvents, resumeToken, &event)
	if err != nil {
		var poll *dex.LongPollTimeoutError
		if errors.As(err, &poll) {
			return event, resumeToken, true, nil
		}
		return event, resumeToken, false, err
	}
	return event, message.ResumeToken, false, nil
}
