package travel

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"path/filepath"
	"slices"

	_ "github.com/mattn/go-sqlite3"
)

type Archive struct {
	db *sql.DB
}

func OpenArchive(ctx context.Context, path string) (*Archive, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: filepath.ToSlash(absolute),
		RawQuery: "_busy_timeout=5000&_journal_mode=WAL&_synchronous=FULL"}
	db, err := sql.Open("sqlite3", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	_, err = db.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS transcript (
			run_id TEXT NOT NULL, sequence INTEGER NOT NULL, turn_number INTEGER NOT NULL,
			turn_id INTEGER NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL,
			PRIMARY KEY (run_id, sequence)
		) WITHOUT ROWID;
		CREATE INDEX IF NOT EXISTS transcript_turn ON transcript (run_id, turn_number, sequence);
	`)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return &Archive{db: db}, nil
}

func (a *Archive) Close() error { return a.db.Close() }

func (a *Archive) writeTurn(ctx context.Context, runID string, first int64, active *turn) error {
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for i, message := range active.Messages {
		raw, err := json.Marshal(message)
		if err != nil {
			return err
		}
		sequence := first + int64(i)
		result, err := tx.ExecContext(ctx, `
			INSERT INTO transcript (run_id, sequence, turn_number, turn_id, model, status, message)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (run_id, sequence) DO UPDATE SET message = excluded.message
			WHERE transcript.turn_number = excluded.turn_number AND transcript.turn_id = excluded.turn_id
			  AND transcript.model = excluded.model AND transcript.status = excluded.status AND transcript.message = excluded.message
		`, runID, sequence, active.Number, active.ID, active.Model, active.Status, string(raw))
		if err != nil {
			return err
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if affected != 1 {
			return fmt.Errorf("transcript record %d conflicts with the committed turn", sequence)
		}
	}
	return tx.Commit()
}

func (a *Archive) page(ctx context.Context, runID string, last int64, query HistoryQuery) (HistoryPage, error) {
	limit := query.Limit
	if limit <= 0 || limit > 50 {
		limit = 50
	}
	rows, err := a.db.QueryContext(ctx, `
		SELECT sequence, turn_id, model, status, message
		FROM transcript WHERE run_id = ? AND sequence <= ?
		ORDER BY sequence DESC LIMIT ?
	`, runID, pageEnd(last, query.Before), limit+1)
	if err != nil {
		return HistoryPage{}, err
	}
	defer rows.Close()

	page := HistoryPage{Messages: []SavedMessage{}, LastSequence: last}
	for rows.Next() {
		var saved SavedMessage
		var raw string
		if err := rows.Scan(&saved.Sequence, &saved.TurnID, &saved.Model, &saved.Status, &raw); err != nil {
			return HistoryPage{}, err
		}
		if len(page.Messages) == limit {
			page.NextBefore = page.Messages[limit-1].Sequence
			break
		}
		if err := json.Unmarshal([]byte(raw), &saved.Message); err != nil {
			return HistoryPage{}, err
		}
		page.Messages = append(page.Messages, saved)
	}
	slices.Reverse(page.Messages)
	return page, rows.Err()
}

func pageEnd(last, before int64) int64 {
	if before > 0 && before <= last {
		return before - 1
	}
	return last
}

type turnMessages struct {
	number   int64
	messages []Message
}

func (a *Archive) turns(ctx context.Context, runID string, after, through int64) ([]turnMessages, error) {
	rows, err := a.db.QueryContext(ctx, `
		SELECT turn_number, message FROM transcript
		WHERE run_id = ? AND turn_number > ? AND turn_number <= ?
		ORDER BY turn_number, sequence
	`, runID, after, through)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var turns []turnMessages
	for rows.Next() {
		var number int64
		var raw string
		if err := rows.Scan(&number, &raw); err != nil {
			return nil, err
		}
		var message Message
		if err := json.Unmarshal([]byte(raw), &message); err != nil {
			return nil, err
		}
		if len(turns) == 0 || turns[len(turns)-1].number != number {
			turns = append(turns, turnMessages{number: number})
		}
		latest := &turns[len(turns)-1]
		latest.messages = append(latest.messages, message)
	}
	return turns, rows.Err()
}
