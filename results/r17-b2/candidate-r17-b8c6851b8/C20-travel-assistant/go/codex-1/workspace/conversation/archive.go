package conversation

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	bolt "go.etcd.io/bbolt"
)

type Archive struct {
	db *bolt.DB
}

func OpenArchive(path string) (*Archive, error) {
	db, err := bolt.Open(path, 0600, &bolt.Options{Timeout: time.Second})
	if err != nil {
		return nil, err
	}
	return &Archive{db: db}, nil
}

func (a *Archive) Close() error {
	return a.db.Close()
}

func turnKey(id uint64) []byte {
	return binary.BigEndian.AppendUint64(nil, id)
}

// The first committed copy wins. An archive retry can see different best-effort
// stream progress, so callers use the canonical copy returned here.
func (a *Archive) save(flowID string, turn Turn) (Turn, error) {
	value, err := json.Marshal(turn)
	if err != nil {
		return Turn{}, err
	}
	err = a.db.Update(func(tx *bolt.Tx) error {
		bucket, err := tx.CreateBucketIfNotExists([]byte(flowID))
		if err != nil {
			return err
		}
		key := turnKey(turn.ID)
		if existing := bucket.Get(key); existing != nil {
			return json.Unmarshal(existing, &turn)
		}
		return bucket.Put(key, value)
	})
	return turn, err
}

type HistoryPage struct {
	Turns      []Turn `json:"turns"`
	NextBefore uint64 `json:"next_before,omitempty"`
}

// Page returns finalized turns newest first, with messages in each turn in
// conversation order. through is the authoritative Dex commit watermark.
func (a *Archive) Page(flowID string, through, before uint64, limit int) (HistoryPage, error) {
	page := HistoryPage{Turns: make([]Turn, 0, limit)}
	if before == 1 || through == 0 {
		return page, nil
	}
	if before > 1 && before-1 < through {
		through = before - 1
	}
	err := a.db.View(func(tx *bolt.Tx) error {
		bucket := tx.Bucket([]byte(flowID))
		if bucket == nil {
			return errors.New("transcript archive missing")
		}
		cursor := bucket.Cursor()
		bound := turnKey(through)
		key, value := cursor.Seek(bound)
		if !bytes.Equal(key, bound) {
			return fmt.Errorf("archived turn %d missing", through)
		}
		for len(page.Turns) < limit && key != nil {
			var turn Turn
			if err := json.Unmarshal(value, &turn); err != nil {
				return err
			}
			page.Turns = append(page.Turns, turn)
			key, value = cursor.Prev()
		}
		if key != nil {
			page.NextBefore = page.Turns[len(page.Turns)-1].ID
		}
		return nil
	})
	return page, err
}
