package travel

import (
	"errors"
	"fmt"
	"regexp"

	"github.com/superdurable/dex/sdk-go/dex"
)

// History layout (sequentially chunked AttributeMap):
//   "current"  the only mutable chunk, at most ChunkSize messages
//   "prev"     a copy of the newest archived chunk, so the model's recent
//              window can span a chunk boundary with two static loads
//   "<token>"  immutable archived chunk, token = zero-padded first sequence
// A page read loads exactly one chunk. Nothing is ever deleted.

const (
	currentChunk = "current"
	prevChunk    = "prev"
)

var tokenPattern = regexp.MustCompile(`^[0-9]{12}$`)

func chunkToken(startSeq int64) string { return fmt.Sprintf("%012d", startSeq) }

func isNotFound(err error) bool {
	var notFound *dex.AttributeNotFoundError
	return errors.As(err, &notFound)
}

func getOrZero[T any](ctx dex.Context, get func(dex.Context) (T, error)) (T, error) {
	value, err := get(ctx)
	if err != nil {
		var zero T
		if isNotFound(err) {
			return zero, nil
		}
		return zero, err
	}
	return value, nil
}

func loadChunk(ctx dex.Context, instance string) (HistoryChunk, error) {
	chunk, err := Messages.Get(ctx, instance)
	if err != nil {
		if isNotFound(err) {
			return HistoryChunk{}, nil
		}
		return HistoryChunk{}, err
	}
	return chunk, nil
}

// appendMessages assigns sequence numbers and stores the messages. The caller
// holds the Turn and HistoryMeta locks and has loaded "current" and "prev".
func appendMessages(ctx dex.Context, messages ...Message) error {
	meta, err := getOrZero(ctx, HistoryMetaAttr.Get)
	if err != nil {
		return err
	}
	current, err := loadChunk(ctx, currentChunk)
	if err != nil {
		return err
	}
	for _, message := range messages {
		message.Seq = meta.NextSeq
		meta.NextSeq++
		if len(current.Messages) == 0 {
			current.StartSeq = message.Seq
		}
		current.Messages = append(current.Messages, message)
		if len(current.Messages) == ChunkSize {
			if err := Messages.Set(ctx, chunkToken(current.StartSeq), current); err != nil {
				return err
			}
			if err := Messages.Set(ctx, prevChunk, current); err != nil {
				return err
			}
			current = HistoryChunk{StartSeq: meta.NextSeq}
		}
	}
	if err := Messages.Set(ctx, currentChunk, current); err != nil {
		return err
	}
	return HistoryMetaAttr.Set(ctx, meta)
}

// recentMessages returns the messages after the summary, oldest first, from
// the two loaded chunks.
func recentMessages(ctx dex.Context, meta HistoryMeta, limit int) ([]Message, error) {
	prev, err := loadChunk(ctx, prevChunk)
	if err != nil {
		return nil, err
	}
	current, err := loadChunk(ctx, currentChunk)
	if err != nil {
		return nil, err
	}
	var recent []Message
	for _, message := range append(append([]Message{}, prev.Messages...), current.Messages...) {
		if message.Seq >= meta.SummaryThrough {
			recent = append(recent, message)
		}
	}
	if limit > 0 && len(recent) > limit {
		recent = recent[len(recent)-limit:]
	}
	return recent, nil
}

// pageFromChunk builds a newest-first page; the chunk must be loaded.
func pageFromChunk(ctx dex.Context, token string) (HistoryPage, error) {
	if token != currentChunk && !tokenPattern.MatchString(token) {
		return HistoryPage{}, fmt.Errorf("invalid history page token %q", token)
	}
	chunk, err := Messages.Get(ctx, token)
	if err != nil {
		if isNotFound(err) {
			if token == currentChunk {
				return HistoryPage{Found: true, Token: token, Messages: []Message{}}, nil
			}
			return HistoryPage{Found: false, Token: token, Messages: []Message{}}, nil
		}
		return HistoryPage{}, err
	}
	page := HistoryPage{Found: true, Token: token, Messages: make([]Message, 0, len(chunk.Messages))}
	for i := len(chunk.Messages) - 1; i >= 0; i-- {
		page.Messages = append(page.Messages, chunk.Messages[i])
	}
	if chunk.StartSeq >= ChunkSize {
		page.OlderPage = chunkToken(chunk.StartSeq - ChunkSize)
	}
	return page, nil
}
