package gym

import (
	"context"
	"errors"
	"strconv"
	"strings"

	"github.com/superdurable/dex/sdk-go/dex"
)

func (c *Controller) Log(ctx context.Context, gymID, cursor string) (LogPage, error) {
	id, err := flowID(gymID)
	if err != nil {
		return LogPage{}, err
	}
	if cursor == "" {
		var life lifecycle
		var head logPosition
		if _, err := c.client.GetAttributes(ctx, id,
			dex.ReadAttribute(gymLifecycle, &life), dex.ReadAttribute(logHead, &head)); err != nil {
			return LogPage{}, err
		}
		if life.Status != openStatus {
			return LogPage{}, ErrGymClosed
		}
		cursor = logCursor(life.Epoch, head.Count)
	}
	return c.readPage(ctx, id, cursor)
}

func (c *Controller) readPage(ctx context.Context, id, cursor string) (LogPage, error) {
	epoch, endText, found := strings.Cut(cursor, ".")
	end, err := strconv.ParseUint(endText, 10, 64)
	if !found || len(epoch) != 32 || err != nil || logCursor(epoch, end) != cursor {
		return LogPage{}, ErrInvalidCursor
	}
	size := min(end, PageSize)
	start := end - size
	var life lifecycle
	var head logPosition
	var tail []logEntry
	chunks := make([][]logEntry, 2)
	reads := []dex.AttributeRead{
		dex.ReadAttribute(gymLifecycle, &life),
		dex.ReadAttribute(logHead, &head),
	}
	firstChunk := start / PageSize
	if size > 0 {
		reads = append(reads, dex.ReadAttributeMapInstance(logChunks, tailKey, &tail))
		lastChunk := (end - 1) / PageSize
		for index := firstChunk; index <= lastChunk; index++ {
			reads = append(reads, dex.ReadAttributeMapInstance(logChunks,
				sealedChunkKey(index), &chunks[index-firstChunk]))
		}
	}
	if _, err := c.client.GetAttributes(ctx, id, reads...); err != nil {
		return LogPage{}, err
	}
	if life.Status != openStatus {
		return LogPage{}, ErrGymClosed
	}
	if epoch != life.Epoch || end > head.Count {
		return LogPage{}, ErrInvalidCursor
	}

	page := LogPage{Entries: make([]CheckIn, 0, size), Cursor: cursor}
	for sequence := end; sequence > start; sequence-- {
		position := sequence - 1
		index, offset := position/PageSize, position%PageSize
		chunk := chunks[index-firstChunk]
		if index == head.Count/PageSize {
			chunk = tail
		}
		if offset >= uint64(len(chunk)) {
			return LogPage{}, errors.New("check-in chunk is missing an entry")
		}
		page.Entries = append(page.Entries, chunk[offset].checkIn())
	}
	if start > 0 {
		page.NextCursor = logCursor(epoch, start)
	}
	return page, nil
}

func logCursor(epoch string, end uint64) string {
	return epoch + "." + strconv.FormatUint(end, 10)
}
