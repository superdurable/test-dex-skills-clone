package gym

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/cockroachdb/pebble"
)

type Store struct {
	db   *pebble.DB
	runs sync.Map // Run ID to *runLocks
}

type runLocks struct {
	lifecycle sync.RWMutex
	log       sync.Mutex
	cardsMu   sync.Mutex
	cards     map[string]*cardLock
}

type cardLock struct {
	mu   sync.Mutex
	refs int
}

func (l *runLocks) lockCard(card string) func() {
	l.cardsMu.Lock()
	entry := l.cards[card]
	if entry == nil {
		entry = &cardLock{}
		l.cards[card] = entry
	}
	entry.refs++
	l.cardsMu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		l.cardsMu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(l.cards, card)
		}
		l.cardsMu.Unlock()
	}
}

func openStore(path string) (*Store, error) {
	db, err := pebble.Open(path, &pebble.Options{})
	if err != nil {
		return nil, err
	}
	return &Store{db: db}, nil
}

func (s *Store) locks(run string) *runLocks {
	if locks, ok := s.runs.Load(run); ok {
		return locks.(*runLocks)
	}
	locks, _ := s.runs.LoadOrStore(run, &runLocks{cards: make(map[string]*cardLock)})
	return locks.(*runLocks)
}

func (s *Store) changeLifecycle(ctx context.Context, run string, opening bool) error {
	locks := s.locks(run)
	locks.lifecycle.Lock()
	defer locks.lifecycle.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	key := run + "/status"
	status, exists, err := read[string](s.db, key)
	if err != nil {
		return err
	}
	if opening && exists {
		if status == "open" {
			return nil
		}
		return ErrGymUnavailable
	}
	target := "closed"
	if opening {
		target = "open"
	}
	if status == target {
		return nil
	}
	return put(s.db, key, target, pebble.Sync)
}

func withGym[T any](ctx context.Context, s *Store, run string, operation func(*runLocks) (T, error)) (T, error) {
	var zero T
	locks := s.locks(run)
	locks.lifecycle.RLock()
	defer locks.lifecycle.RUnlock()
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	status, _, err := read[string](s.db, run+"/status")
	if err != nil {
		return zero, err
	}
	if status != "open" {
		return zero, ErrGymUnavailable
	}
	return operation(locks)
}

type reader interface {
	Get([]byte) ([]byte, io.Closer, error)
}

func read[T any](r reader, key string) (T, bool, error) {
	var result T
	raw, closer, err := r.Get([]byte(key))
	if errors.Is(err, pebble.ErrNotFound) {
		return result, false, nil
	}
	if err != nil {
		return result, false, err
	}
	err = json.Unmarshal(raw, &result)
	return result, true, errors.Join(err, closer.Close())
}

type setter interface {
	Set(key, value []byte, opts *pebble.WriteOptions) error
}

func put[T any](w setter, key string, value T, opts *pebble.WriteOptions) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return w.Set([]byte(key), raw, opts)
}

type receipt[T any] struct {
	Input [32]byte `json:"input_sha256"`
	Value T        `json:"value"`
}

// The caller holds the lock for the mutation and its receipt.
func mutate[I, O any](ctx context.Context, s *Store, key string, input I, update func(*pebble.Batch) (O, error)) (O, error) {
	var zero O
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return zero, err
	}
	hash := sha256.Sum256(raw)
	previous, found, err := read[receipt[O]](s.db, key)
	if err != nil {
		return zero, err
	}
	if found {
		if previous.Input != hash {
			return zero, ErrOperationReused
		}
		return previous.Value, nil
	}
	batch := s.db.NewBatch()
	defer batch.Close()
	value, err := update(batch)
	if err != nil {
		return zero, err
	}
	if err := put(batch, key, receipt[O]{Input: hash, Value: value}, nil); err != nil {
		return zero, err
	}
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	return value, batch.Commit(pebble.Sync)
}

func memberKey(run, card string) string { return run + "/member/" + card }

func memberMutation[I any](ctx context.Context, s *Store, run, card, kind, id string, input I, change func(Member, bool) (Member, error)) (Member, error) {
	return withGym(ctx, s, run, func(locks *runLocks) (Member, error) {
		unlock := locks.lockCard(card)
		defer unlock()
		key := memberKey(run, card)
		opKey := fmt.Sprintf("%s/%s/%x/%s", run, kind, card, id)
		return mutate(ctx, s, opKey, input, func(batch *pebble.Batch) (Member, error) {
			current, found, err := read[Member](s.db, key)
			if err != nil {
				return Member{}, err
			}
			member, err := change(current, found)
			if err != nil {
				return Member{}, err
			}
			return member, put(batch, key, member, nil)
		})
	})
}

func (s *Store) getMember(ctx context.Context, run, card string) (Member, error) {
	return withGym(ctx, s, run, func(_ *runLocks) (Member, error) {
		member, found, err := read[Member](s.db, memberKey(run, card))
		if err == nil && !found {
			err = ErrMemberNotFound
		}
		return member, err
	})
}

func logKey(run string, sequence uint64) string {
	return run + "/log/" + string(binary.BigEndian.AppendUint64(nil, sequence))
}

func (s *Store) appendCheckIn(ctx context.Context, run string, visit Visit) (CheckIn, error) {
	return withGym(ctx, s, run, func(locks *runLocks) (CheckIn, error) {
		locks.log.Lock()
		defer locks.log.Unlock()
		return mutate(ctx, s, run+"/visit/"+visit.OperationID, visit, func(batch *pebble.Batch) (CheckIn, error) {
			if _, found, err := read[Member](s.db, memberKey(run, visit.CardNumber)); err != nil {
				return CheckIn{}, err
			} else if !found {
				return CheckIn{}, ErrMemberNotFound
			}
			head, _, err := read[CheckIn](s.db, run+"/head")
			if err != nil {
				return CheckIn{}, err
			}
			now := time.Now().UTC()
			if now.Before(head.Time) {
				now = head.Time
			}
			entry := CheckIn{Sequence: head.Sequence + 1, CardNumber: visit.CardNumber, Time: now}
			if err := put(batch, logKey(run, entry.Sequence), entry, nil); err != nil {
				return CheckIn{}, err
			}
			return entry, put(batch, run+"/head", entry, nil)
		})
	})
}

func pageCursor(run string, newest uint64) string {
	return base64.RawURLEncoding.EncodeToString([]byte(run + string(binary.BigEndian.AppendUint64(nil, newest))))
}

func cursorSequence(run, cursor string, head uint64) (uint64, error) {
	if cursor == "" {
		return head, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil || len(raw) != len(run)+8 || !strings.HasPrefix(string(raw), run) {
		return 0, ErrInvalidCursor
	}
	sequence := binary.BigEndian.Uint64(raw[len(run):])
	if sequence > head || cursor != pageCursor(run, sequence) {
		return 0, ErrInvalidCursor
	}
	return sequence, nil
}

func (s *Store) readPage(ctx context.Context, run, cursor string) (Page, error) {
	return withGym(ctx, s, run, func(_ *runLocks) (Page, error) {
		snapshot := s.db.NewSnapshot()
		defer snapshot.Close()
		head, _, err := read[CheckIn](snapshot, run+"/head")
		if err != nil {
			return Page{}, err
		}
		newest, err := cursorSequence(run, cursor, head.Sequence)
		if err != nil {
			return Page{}, err
		}
		page := Page{Cursor: pageCursor(run, newest), Entries: make([]CheckIn, 0, PageSize)}
		if newest == 0 {
			return page, nil
		}
		entries, err := snapshot.NewIter(&pebble.IterOptions{
			LowerBound: []byte(run + "/log/"),
			UpperBound: []byte(logKey(run, newest+1)),
		})
		if err != nil {
			return Page{}, err
		}
		defer entries.Close()
		for valid := entries.Last(); valid && len(page.Entries) < PageSize; valid = entries.Prev() {
			var entry CheckIn
			if err := json.Unmarshal(entries.Value(), &entry); err != nil {
				return Page{}, err
			}
			page.Entries = append(page.Entries, entry)
		}
		if len(page.Entries) == PageSize {
			last := page.Entries[PageSize-1].Sequence
			if last > 1 {
				page.NextCursor = pageCursor(run, last-1)
			}
		}
		return page, entries.Error()
	})
}
