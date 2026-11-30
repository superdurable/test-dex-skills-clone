package library.migration;

import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;

import library.migration.CatalogServices.ExportPage;
import library.migration.CatalogServices.ExportRecord;

final class PageSpool implements AutoCloseable {
    private final Connection db;

    PageSpool(Path file) throws SQLException {
        db = DriverManager.getConnection("jdbc:sqlite:" + file.toAbsolutePath());
        try (var statement = db.createStatement()) {
            statement.execute("PRAGMA busy_timeout = 5000");
            statement.execute("PRAGMA journal_mode = WAL");
            statement.execute("PRAGMA synchronous = FULL");
            statement.execute("""
                    CREATE TABLE IF NOT EXISTS pages (
                        run_id TEXT NOT NULL,
                        page_number INTEGER NOT NULL,
                        next_cursor TEXT,
                        record_count INTEGER NOT NULL,
                        PRIMARY KEY (run_id, page_number)
                    ) WITHOUT ROWID
                    """);
            statement.execute("""
                    CREATE TABLE IF NOT EXISTS records (
                        run_id TEXT NOT NULL,
                        page_number INTEGER NOT NULL,
                        record_offset INTEGER NOT NULL,
                        record_number INTEGER NOT NULL,
                        title TEXT NOT NULL,
                        refers_to_record_number INTEGER,
                        PRIMARY KEY (run_id, page_number, record_offset)
                    ) WITHOUT ROWID
                    """);
        } catch (SQLException failure) {
            try {
                db.close();
            } catch (SQLException cleanup) {
                failure.addSuppressed(cleanup);
            }
            throw failure;
        }
    }

    synchronized PageInfo findPage(String runId, int pageNumber) throws SQLException {
        try (var query = db.prepareStatement("""
                SELECT next_cursor, record_count FROM pages WHERE run_id = ? AND page_number = ?
                """)) {
            query.setString(1, runId);
            query.setInt(2, pageNumber);
            try (var rows = query.executeQuery()) {
                return rows.next() ? new PageInfo(rows.getString(1), rows.getInt(2)) : null;
            }
        }
    }

    synchronized PageInfo stagePage(String runId, int pageNumber, ExportPage page) throws SQLException {
        // One transaction publishes an immutable page and all its records, including to a retried Step.
        db.setAutoCommit(false);
        try (var insert = db.prepareStatement("""
                INSERT INTO pages (run_id, page_number, next_cursor, record_count)
                VALUES (?, ?, ?, ?) ON CONFLICT (run_id, page_number) DO NOTHING
                """)) {
            insert.setString(1, runId);
            insert.setInt(2, pageNumber);
            insert.setString(3, page.nextCursor());
            insert.setInt(4, page.records().size());
            int added = insert.executeUpdate();
            if (added == 1) {
                insertRecords(runId, pageNumber, page);
            }
            PageInfo result = findPage(runId, pageNumber);
            db.commit();
            return result;
        } catch (SQLException | RuntimeException failure) {
            try {
                db.rollback();
            } catch (SQLException cleanup) {
                failure.addSuppressed(cleanup);
            }
            throw failure;
        } finally {
            db.setAutoCommit(true);
        }
    }

    private void insertRecords(String runId, int pageNumber, ExportPage page) throws SQLException {
        try (var insert = db.prepareStatement("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?)")) {
            int offset = 0;
            for (ExportRecord record : page.records()) {
                insert.setString(1, runId);
                insert.setInt(2, pageNumber);
                insert.setInt(3, offset++);
                insert.setLong(4, record.recordNumber());
                insert.setString(5, record.title());
                insert.setObject(6, record.refersToRecordNumber());
                insert.addBatch();
            }
            insert.executeBatch();
        }
    }

    synchronized ExportRecord getRecord(String runId, int pageNumber, int offset) throws SQLException {
        try (var query = db.prepareStatement("""
                SELECT record_number, title, refers_to_record_number FROM records
                WHERE run_id = ? AND page_number = ? AND record_offset = ?
                """)) {
            query.setString(1, runId);
            query.setInt(2, pageNumber);
            query.setInt(3, offset);
            try (var rows = query.executeQuery()) {
                if (!rows.next()) {
                    throw new SQLException("Staged export record missing at page " + pageNumber + ", offset " + offset);
                }
                long reference = rows.getLong(3);
                Long optionalReference = rows.wasNull() ? null : reference;
                return new ExportRecord(rows.getLong(1), rows.getString(2), optionalReference);
            }
        }
    }

    @Override
    public synchronized void close() throws SQLException {
        db.close();
    }

    record PageInfo(String nextCursor, int recordCount) {}
}
