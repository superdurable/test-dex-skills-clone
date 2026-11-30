package meter

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	_ "modernc.org/sqlite"
)

type Receipts struct {
	db *sql.DB
}

func OpenReceipts(ctx context.Context, path string) (*Receipts, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.ExecContext(ctx, `PRAGMA journal_mode = WAL;
		CREATE TABLE IF NOT EXISTS completed_readings (
			meter_id TEXT NOT NULL,
			sequence INTEGER NOT NULL,
			PRIMARY KEY (meter_id, sequence)
		) WITHOUT ROWID;`)
	if err != nil {
		return nil, errors.Join(fmt.Errorf("initialize reading receipts: %w", err), db.Close())
	}
	return &Receipts{db: db}, nil
}

func (r *Receipts) Close() error { return r.db.Close() }

func (r *Receipts) Contains(ctx context.Context, reading Reading) (bool, error) {
	var found bool
	err := r.db.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM completed_readings WHERE meter_id = ? AND sequence = ?
	)`, reading.MeterID, reading.Sequence).Scan(&found)
	if err != nil {
		return false, fmt.Errorf("read completion receipt: %w", err)
	}
	return found, nil
}

func (r *Receipts) Save(ctx context.Context, reading Reading) error {
	_, err := r.db.ExecContext(ctx, `INSERT INTO completed_readings (meter_id, sequence)
		VALUES (?, ?) ON CONFLICT (meter_id, sequence) DO NOTHING`,
		reading.MeterID, reading.Sequence)
	if err != nil {
		return fmt.Errorf("save completion receipt: %w", err)
	}
	return nil
}
