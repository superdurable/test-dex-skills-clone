// Package travel implements the durable travel assistant as one long-lived
// Dex Flow per employee (Flow ID "travel-<employee>").
package travel

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// PageSize is the number of messages in one immutable history page.
	PageSize = 50
	// SummarizeAfter is how many unsummarized messages trigger compaction.
	SummarizeAfter = 30
	// KeepUnsummarized is how many of the newest messages compaction leaves verbatim.
	KeepUnsummarized = 10
	// ContextCap bounds the verbatim messages sent to the model.
	ContextCap = 60
	// MaxToolRounds bounds model->tool loops in one answer.
	MaxToolRounds = 6
)

// Message roles.
const (
	RoleUser      = "user"
	RoleAssistant = "assistant"
	RoleTool      = "tool"
	RoleNotice    = "notice" // shown to the employee, never sent to the model
)

type ToolCall struct {
	CallID    string `json:"callId"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type Message struct {
	Seq       int64     `json:"seq"`
	Role      string    `json:"role"`
	Text      string    `json:"text,omitempty"`
	MessageID string    `json:"messageId,omitempty"` // user messages: the sender's ID
	TurnID    string    `json:"turnId,omitempty"`
	Model     string    `json:"model,omitempty"` // assistant messages: model that wrote it
	ToolCalls []ToolCall `json:"toolCalls,omitempty"`
	CallID    string    `json:"callId,omitempty"` // tool messages
	IsError   bool      `json:"isError,omitempty"`
	SentAt    time.Time `json:"sentAt,omitempty"`
}

// OpenCall is the assistant tool call of the current answer that has no result yet.
type OpenCall struct {
	ToolCall
	NeedsApproval bool `json:"needsApproval"`
	Decided       bool `json:"decided"`  // approve or reject already accepted
	Admitted      bool `json:"admitted"` // approved: the charge/credit may start or has started
}

type TurnState struct {
	ID            string    `json:"id"`
	Active        bool      `json:"active"`
	Model         string    `json:"model"`
	Rounds        int       `json:"rounds"`
	StopRequested bool      `json:"stopRequested"`
	Open          *OpenCall `json:"open,omitempty"`
}

type Conversation struct {
	Employee          string    `json:"employee"`
	NextSeq           int64     `json:"nextSeq"`
	ArchivedPages     int64     `json:"archivedPages"`
	Summary           string    `json:"summary,omitempty"`
	SummarizedThrough int64     `json:"summarizedThrough"` // messages with Seq below this are in Summary
	Turn              TurnState `json:"turn"`
}

type HistoryPage struct {
	Messages []Message `json:"messages"`
}

type QueuedMessage struct {
	MessageID string    `json:"messageId"`
	Text      string    `json:"text"`
	SentAt    time.Time `json:"sentAt"`
}

type AnswerDelta struct {
	TurnID  string `json:"turnId"`
	Attempt int32  `json:"attempt"` // a new attempt restarts the text
	Model   string `json:"model"`
	Delta   string `json:"delta"`
}

var (
	ConversationAttr = dex.DefineAttribute[Conversation]("conversation")
	RecentAttr       = dex.DefineAttribute[[]Message]("recent-messages")
	ArchiveMap       = dex.DefineAttributeMap[HistoryPage]("history-pages")
	ModelChoiceAttr  = dex.DefineAttribute[string]("model-choice")
	UserMessages     = dex.DefineChannel[QueuedMessage]("user-messages")
	AnswerStream     = dex.DefineStream[AnswerDelta]("answer", 64<<20)
)

func FlowIDFor(employee string) string { return "travel-" + employee }

func PageKey(page int64) string { return fmt.Sprintf("p%010d", page) }

func notFound(err error) bool {
	var nf *dex.AttributeNotFoundError
	return errors.As(err, &nf)
}

// state is the working copy of the conversation inside one handler.
type state struct {
	conv   Conversation
	recent []Message
}

func loadState(ctx dex.Context) (*state, error) {
	s := &state{}
	var err error
	if s.conv, err = ConversationAttr.Get(ctx); err != nil && !notFound(err) {
		return nil, err
	}
	if s.recent, err = RecentAttr.Get(ctx); err != nil && !notFound(err) {
		return nil, err
	}
	return s, nil
}

func (s *state) save(ctx dex.Context) error {
	if err := ConversationAttr.Set(ctx, s.conv); err != nil {
		return err
	}
	return RecentAttr.Set(ctx, s.recent)
}

// append adds a message; when the recent window reaches two pages the oldest
// page moves, as one immutable value, into the archive map.
func (s *state) append(ctx dex.Context, m Message) (Message, error) {
	m.Seq = s.conv.NextSeq
	s.conv.NextSeq++
	if m.SentAt.IsZero() {
		m.SentAt = time.Now().UTC()
	}
	s.recent = append(s.recent, m)
	if len(s.recent) >= 2*PageSize {
		page := HistoryPage{Messages: append([]Message(nil), s.recent[:PageSize]...)}
		if err := ArchiveMap.Set(ctx, PageKey(s.conv.ArchivedPages), page); err != nil {
			return m, err
		}
		s.conv.ArchivedPages++
		s.recent = append([]Message(nil), s.recent[PageSize:]...)
	}
	return m, nil
}

func (s *state) notice(ctx dex.Context, turnID, text string) error {
	_, err := s.append(ctx, Message{Role: RoleNotice, Text: text, TurnID: turnID, SentAt: time.Now().UTC()})
	return err
}

// activeTurn reports whether the handler's turn is still the active, current one.
func (s *state) activeTurn(turnID string) bool {
	return s.conv.Turn.Active && s.conv.Turn.ID == turnID
}

// ReadHistoryPage reads one page of the full history without a Worker.
// page < 0 means the newest page. It returns the page, the previous page
// number (-1 when none) and the total message count.
func ReadHistoryPage(ctx context.Context, client *dex.Client, flowID string, page int64) (msgs []Message, prev int64, current int64, total int64, err error) {
	var conv Conversation
	var recent []Message
	if _, err = client.GetAttributes(ctx, flowID,
		dex.ReadAttribute(ConversationAttr, &conv), dex.ReadAttribute(RecentAttr, &recent)); err != nil {
		return nil, -1, 0, 0, err
	}
	last := (conv.NextSeq - 1) / PageSize
	if conv.NextSeq == 0 {
		return nil, -1, 0, 0, nil
	}
	if page < 0 || page > last {
		page = last
	}
	if page < conv.ArchivedPages {
		var hp HistoryPage
		if _, err = client.GetAttributes(ctx, flowID, dex.ReadAttributeMapInstance(ArchiveMap, PageKey(page), &hp)); err != nil {
			return nil, -1, 0, 0, err
		}
		return hp.Messages, page - 1, page, conv.NextSeq, nil
	}
	for _, m := range recent {
		if m.Seq/PageSize == page {
			msgs = append(msgs, m)
		}
	}
	return msgs, page - 1, page, conv.NextSeq, nil
}
