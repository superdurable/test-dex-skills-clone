package travel

import (
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// HistoryKey is the map instance key of message seq.
func HistoryKey(seq int64) string { return fmt.Sprintf("%012d", seq) }

func getOr[T any](ctx dex.Context, a dex.Attribute[T], def T) (T, error) {
	v, err := a.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return def, nil
	}
	if err != nil {
		return def, err
	}
	return v, nil
}

// appendMessages stores messages in the history and the recent window.
// The caller holds the Turn lock. It returns the new window.
func appendMessages(ctx dex.Context, msgs ...Message) ([]Message, error) {
	meta, err := getOr(ctx, Meta, HistoryMeta{NextSeq: 1})
	if err != nil {
		return nil, err
	}
	if meta.NextSeq < 1 {
		meta.NextSeq = 1
	}
	recent, err := getOr(ctx, Recent, nil)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	for _, m := range msgs {
		m.Seq = meta.NextSeq
		meta.NextSeq++
		if m.At.IsZero() {
			m.At = now
		}
		if err := Messages.Set(ctx, HistoryKey(m.Seq), m); err != nil {
			return nil, err
		}
		recent = append(recent, m)
	}
	if len(recent) > recentHardCap {
		recent = recent[len(recent)-recentHardCap:]
	}
	if err := Meta.Set(ctx, meta); err != nil {
		return nil, err
	}
	if err := Recent.Set(ctx, recent); err != nil {
		return nil, err
	}
	return recent, nil
}

// afterTurn picks the Step that follows a finished answer.
func afterTurn(window []Message) (*dex.StepDecision, error) {
	if len(window) > compactAbove {
		return dex.GoTo(summarize{}, nil), nil
	}
	return dex.GoTo(waitForMessage{}, nil), nil
}

func currentTurn(ctx dex.Context, seq int64) (TurnState, bool, error) {
	t, err := getOr(ctx, Turn, TurnState{})
	if err != nil {
		return t, false, err
	}
	return t, t.Active && t.Seq == seq, nil
}

func emit(ctx dex.Context, ev AnswerEvent) {
	// Streams are best effort; the committed state is the truth.
	_ = Answer.Write(ctx, ev)
}

func isMutation(name string) bool { return name == "book_flight" || name == "cancel_booking" }
