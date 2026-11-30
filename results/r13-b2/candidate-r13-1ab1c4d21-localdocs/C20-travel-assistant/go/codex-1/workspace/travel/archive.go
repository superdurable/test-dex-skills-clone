package travel

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"time"

	bolt "go.etcd.io/bbolt"
)

type Archive struct{ db *bolt.DB }

func OpenArchive(path string) (*Archive, error) {
	db, err := bolt.Open(path, 0600, &bolt.Options{Timeout: 2 * time.Second})
	if err != nil {
		return nil, err
	}
	return &Archive{db: db}, nil
}

func (archive *Archive) Close() error { return archive.db.Close() }

func archiveKey(flowID, runID string) []byte { return []byte(flowID + "/" + runID) }

func sequenceKey(sequence uint64) []byte {
	return binary.BigEndian.AppendUint64(nil, sequence)
}

// write is repeatable across a Worker crash after the transaction commits.
func (archive *Archive) write(flowID, runID string, messages []Message) error {
	return archive.db.Update(func(tx *bolt.Tx) error {
		bucket, err := tx.CreateBucketIfNotExists(archiveKey(flowID, runID))
		if err != nil {
			return err
		}
		for _, message := range messages {
			key := sequenceKey(message.Sequence)
			value, err := json.Marshal(message)
			if err != nil {
				return err
			}
			if existing := bucket.Get(key); existing != nil {
				if !bytes.Equal(existing, value) {
					return fmt.Errorf("archive conflict at message %d", message.Sequence)
				}
				continue
			}
			if err := bucket.Put(key, value); err != nil {
				return err
			}
		}
		return nil
	})
}

// ReadRange reads one inclusive sequence range from a previously observed snapshot.
func (archive *Archive) ReadRange(snapshot Snapshot, first, last uint64) ([]Message, error) {
	messages := make([]Message, 0)
	if first > last {
		return messages, nil
	}
	archivedLast := min(last, snapshot.ArchivedThrough)
	if first <= archivedLast {
		err := archive.db.View(func(tx *bolt.Tx) error {
			bucket := tx.Bucket(archiveKey(snapshot.FlowID, snapshot.RunID))
			if bucket == nil {
				return fmt.Errorf("committed conversation archive is missing")
			}
			cursor := bucket.Cursor()
			key, data := cursor.Seek(sequenceKey(first))
			for sequence := first; sequence <= archivedLast; sequence++ {
				if !bytes.Equal(key, sequenceKey(sequence)) {
					return fmt.Errorf("committed message %d is missing", sequence)
				}
				var message Message
				if err := json.Unmarshal(data, &message); err != nil {
					return err
				}
				messages = append(messages, message)
				key, data = cursor.Next()
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	for _, message := range snapshot.CurrentMessages {
		if message.Sequence >= first && message.Sequence <= last {
			messages = append(messages, message)
		}
	}
	return messages, nil
}
