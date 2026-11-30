package org.library.migration;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

public final class Dtos {
    private Dtos() {}

    /** Start input of a migration. */
    public record MigrationRequest(
            @JsonProperty("migrationNumber") String migrationNumber,
            @JsonProperty("branchId") String branchId) {}

    /** Input of the reader Step: where to read next. cursor is null for the first page. */
    public record ReadCursor(
            @JsonProperty("branchId") String branchId,
            @JsonProperty("cursor") String cursor) {}

    /** One export page handed from the reader to the writer, in export order. */
    public record Page(
            @JsonProperty("records") List<CatalogRecord> records,
            @JsonProperty("last") boolean last) {}

    /** Input of the writer Steps. */
    public record WriteWork(
            @JsonProperty("branchId") String branchId,
            @JsonProperty("records") List<CatalogRecord> records,
            @JsonProperty("last") boolean last) {}

    public record BranchRef(@JsonProperty("branchId") String branchId) {}

    /** Final report and live progress. */
    public record Progress(
            @JsonProperty("recordsRead") long recordsRead,
            @JsonProperty("recordsWritten") long recordsWritten,
            @JsonProperty("readingFinished") boolean readingFinished) {}
}
