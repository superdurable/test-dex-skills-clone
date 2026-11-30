// Package controller is a minimal boundary over the travel Flow: it wires the Worker and Client,
// starts an employee's conversation, triggers every user action, and reads state.
package controller

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"travelassistant/travel"
)

// ErrBadEmployee is returned for an employee id that cannot form a Flow ID.
var ErrBadEmployee = errors.New("invalid employee id")

var employeePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Controller owns the Worker and the Client of one process.
type Controller struct {
	flow         *travel.TravelConversationFlow
	cache        *blobcache.Cache
	client       *dex.Client
	worker       *dex.Worker
	workerResult chan error
}

// Start builds the Registry, Client and pull Worker, and waits until the Worker is registered.
func Start(ctx context.Context, dexAddress, cacheDir string, services travel.Services) (*Controller, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	flow := travel.NewTravelConversationFlow(services)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	c := &Controller{flow: flow, cache: cache, client: client, worker: worker, workerResult: make(chan error, 1)}
	go func() { c.workerResult <- worker.Start() }()
	readyCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(readyCtx); err != nil {
		return nil, errors.Join(err, c.Shutdown(context.Background()))
	}
	return c, nil
}

// Shutdown drains the Worker, then closes the Client and the cache.
func (c *Controller) Shutdown(ctx context.Context) error {
	stopErr := c.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-c.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, c.client.Close(), c.cache.Close())
}

func flowID(employeeID string) (string, error) {
	if !employeePattern.MatchString(employeeID) {
		return "", ErrBadEmployee
	}
	return travel.FlowIDFor(employeeID), nil
}

// StartConversation starts the employee's one conversation. It is safe to call every time:
// the stable Flow ID and Request ID make a repeat return the existing run.
func (c *Controller) StartConversation(ctx context.Context, employeeID string) error {
	id, err := flowID(employeeID)
	if err != nil {
		return err
	}
	requestID := "start-" + id
	_, err = c.client.StartFlow(ctx, c.flow, id, travel.Cursor{}, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		return nil
	}
	return err
}

// withLockRetry repeats a call that lost a lock race. The locks are held only by short Steps and
// by a running booking, so a bounded retry is enough.
func withLockRetry(ctx context.Context, call func() error) error {
	for {
		err := call()
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			return err
		}
		select {
		case <-time.After(150 * time.Millisecond):
		case <-ctx.Done():
			return errors.Join(err, ctx.Err())
		}
	}
}

// SendMessage queues a message. messageID makes a retried send idempotent.
func (c *Controller) SendMessage(ctx context.Context, employeeID, messageID, text string) (travel.SendResult, error) {
	id, err := flowID(employeeID)
	if err != nil {
		return travel.SendResult{}, err
	}
	if messageID == "" {
		return travel.SendResult{Reason: "message id is required"}, nil
	}
	if err := c.StartConversation(ctx, employeeID); err != nil {
		return travel.SendResult{}, err
	}
	requestID := "send-" + messageID
	var result travel.SendResult
	err = c.client.InvokeRPCWithOptions(ctx, id, c.flow.SendUserMessage, travel.UserMessage{ID: messageID, Text: text}, &result,
		dex.RPCInvokeOptions{RequestID: &requestID})
	return result, err
}

// StopAnswer ends the current answer. A booking or cancellation that already started finishes first.
func (c *Controller) StopAnswer(ctx context.Context, employeeID string) (travel.StopResult, error) {
	id, err := flowID(employeeID)
	if err != nil {
		return travel.StopResult{}, err
	}
	var result travel.StopResult
	err = withLockRetry(ctx, func() error { return c.client.InvokeRPC(ctx, id, c.flow.StopAnswer, nil, &result) })
	return result, err
}

// Respond answers the pending approval.
func (c *Controller) Respond(ctx context.Context, employeeID string, response travel.ApprovalResponse) (travel.ApprovalResult, error) {
	id, err := flowID(employeeID)
	if err != nil {
		return travel.ApprovalResult{}, err
	}
	var result travel.ApprovalResult
	err = withLockRetry(ctx, func() error { return c.client.InvokeRPC(ctx, id, c.flow.RespondToApproval, response, &result) })
	return result, err
}

// SwitchModel sets the model for the next answer.
func (c *Controller) SwitchModel(ctx context.Context, employeeID, model string) (string, error) {
	id, err := flowID(employeeID)
	if err != nil {
		return "", err
	}
	if err := c.StartConversation(ctx, employeeID); err != nil {
		return "", err
	}
	var out string
	err = c.client.InvokeRPC(ctx, id, c.flow.SwitchModel, model, &out)
	return out, err
}

// HistoryPage is one page of the saved history. Messages are oldest first inside the page.
// OlderToken is the token of the previous page, empty at the start of the conversation.
type HistoryPage struct {
	Token      string           `json:"token"`
	Messages   []travel.Message `json:"messages"`
	OlderToken string           `json:"olderToken,omitempty"`
}

// ErrBadPageToken is returned for a token that is not a page of this history.
var ErrBadPageToken = errors.New("invalid page token")

// HistoryPage reads one page without waking a Worker. An empty token means the newest page.
func (c *Controller) HistoryPage(ctx context.Context, employeeID, token string) (HistoryPage, error) {
	id, err := flowID(employeeID)
	if err != nil {
		return HistoryPage{}, err
	}
	if token == "" {
		var conv travel.Conversation
		if _, err := c.client.GetAttributes(ctx, id, dex.ReadAttribute(travel.ConversationAttr, &conv)); err != nil {
			return HistoryPage{}, err
		}
		token = travel.ChunkKey(conv.NextSeq - 1)
	}
	if !travel.ValidChunkKey(token) {
		return HistoryPage{}, ErrBadPageToken
	}
	var chunk travel.Chunk
	if _, err := c.client.GetAttributes(ctx, id, dex.ReadAttributeMapInstance(travel.History, token, &chunk)); err != nil {
		return HistoryPage{}, err
	}
	return HistoryPage{Token: token, Messages: chunk.Messages, OlderToken: travel.PrevChunkKey(token)}, nil
}

// LiveAnswer is the text of the answer being written, rebuilt from the Stream.
type LiveAnswer struct {
	TurnID int    `json:"turnId"`
	Text   string `json:"text"`
	// ResumeToken continues the live feed after this text.
	ResumeToken string `json:"resumeToken"`
}

// State is everything a screen needs after a reload.
type State struct {
	EmployeeID   string                `json:"employeeId"`
	Started      bool                  `json:"started"`
	Conversation travel.Conversation   `json:"conversation"`
	Model        string                `json:"model"`
	Summary      travel.ContextSummary `json:"summary"`
	// Approval is the latest approval; the employee must decide when Status is "pending".
	Approval *travel.Approval     `json:"approval,omitempty"`
	Queued   []travel.UserMessage `json:"queued"`
	Latest   HistoryPage          `json:"latestPage"`
	Live     *LiveAnswer          `json:"liveAnswer,omitempty"`
}

// State reads the saved state and, if an answer is being written, the text so far.
func (c *Controller) State(ctx context.Context, employeeID string) (State, error) {
	id, err := flowID(employeeID)
	if err != nil {
		return State{}, err
	}
	state := State{EmployeeID: employeeID, Model: travel.ModelFast, Queued: []travel.UserMessage{}}
	var approval travel.Approval
	var model string
	result, err := c.client.GetAttributes(ctx, id,
		dex.ReadAttribute(travel.ConversationAttr, &state.Conversation),
		dex.ReadAttribute(travel.SummaryAttr, &state.Summary),
		dex.ReadAttribute(travel.ApprovalAttr, &approval),
		dex.ReadAttribute(travel.ModelChoiceAttr, &model),
	)
	var notFound *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &notFound) {
		return state, nil // not started yet
	}
	if err != nil {
		return State{}, err
	}
	state.Started = true
	if model != "" {
		state.Model = model
	}
	if result.IsSet(travel.ApprovalAttr) {
		state.Approval = &approval
	}
	if err := c.client.InvokeRPC(ctx, id, c.flow.GetQueuedMessages, nil, &state.Queued); err != nil {
		return State{}, err
	}
	if state.Queued == nil {
		state.Queued = []travel.UserMessage{}
	}
	if state.Latest, err = c.HistoryPage(ctx, employeeID, ""); err != nil {
		return State{}, err
	}
	if state.Conversation.Active {
		if state.Live, err = c.liveAnswer(ctx, id, state.Conversation.TurnID); err != nil {
			return State{}, err
		}
	}
	return state, nil
}

// liveAnswer walks the Stream newest-first back to the start of the turn's current attempt.
func (c *Controller) liveAnswer(ctx context.Context, id string, turnID int) (*LiveAnswer, error) {
	live := &LiveAnswer{TurnID: turnID}
	var parts []string
	token := ""
	for page := 0; page < 20; page++ {
		var listed dex.StreamMessagesPage[travel.StreamEvent]
		if err := c.client.ListStreamMessages(ctx, id, travel.AnswerStream, 100, token, &listed); err != nil {
			return nil, err
		}
		for _, message := range listed.Messages {
			if live.ResumeToken == "" {
				live.ResumeToken = message.ResumeToken
			}
			event := message.Value
			if event.TurnID != turnID {
				continue
			}
			if event.Kind == "delta" {
				parts = append(parts, event.Text)
			}
			if event.Kind == "start" {
				return finishLive(live, parts), nil
			}
		}
		if listed.NextPageToken == "" {
			break
		}
		token = listed.NextPageToken
	}
	return finishLive(live, parts), nil
}

func finishLive(live *LiveAnswer, newestFirst []string) *LiveAnswer {
	var text strings.Builder
	for i := len(newestFirst) - 1; i >= 0; i-- {
		text.WriteString(newestFirst[i])
	}
	live.Text = text.String()
	return live
}

// ReadAnswerStream waits up to wait for the next live event after resumeToken. An empty token
// starts at the oldest retained event; callers that reloaded use State().Live.ResumeToken.
func (c *Controller) ReadAnswerStream(ctx context.Context, employeeID, resumeToken string, wait time.Duration) (*travel.StreamEvent, string, error) {
	id, err := flowID(employeeID)
	if err != nil {
		return nil, "", err
	}
	readCtx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	var event travel.StreamEvent
	message, err := c.client.ReadStream(readCtx, id, travel.AnswerStream, resumeToken, &event)
	var longPoll *dex.LongPollTimeoutError
	switch {
	case errors.As(err, &longPoll), errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil:
		return nil, resumeToken, nil
	case err != nil:
		return nil, resumeToken, fmt.Errorf("read answer stream: %w", err)
	}
	return &event, message.ResumeToken, nil
}
