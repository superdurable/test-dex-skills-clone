package org.library.migration;

import java.util.List;

/** Wire types. Field names are durable: open migrations decode them. */
public final class Dtos {
    private Dtos() {}

    public record MigrationRequest(Long migrationNumber, String branchId) {}

    public record CatalogRecord(Long recordNumber, String title, Long refersToRecordNumber) {}

    /** One export page parked in Dex state until the writer has written all of it. */
    public record PageData(List<CatalogRecord> records, boolean last, long bytes) {}

    public record ReadInput(String cursor, Integer pageIndex) {}

    public record WriteInput(Integer pageIndex, Integer offset) {}

    public record Report(Long recordsRead, Long recordsWritten) {}
}
