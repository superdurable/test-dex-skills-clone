package com.library.migration;

/** New catalog. One record per call; the record number is the idempotency reference. */
public interface NewCatalog {
    void writeRecord(long recordNumber, MigrationFlow.LibraryRecord record);

    /** Fixed result: every write succeeds. */
    static NewCatalog fixed() {
        return (recordNumber, record) -> { };
    }
}
