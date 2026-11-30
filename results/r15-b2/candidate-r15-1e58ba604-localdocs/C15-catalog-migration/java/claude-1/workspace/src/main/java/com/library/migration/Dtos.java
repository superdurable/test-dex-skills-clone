package com.library.migration;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

/** Wire types of the migration. Property names are durable: open Flows decode them. */
public final class Dtos {
    private Dtos() {}

    /** Start input: one migration covers one branch. */
    public record MigrationRequest(
            @JsonProperty("migrationNumber") long migrationNumber,
            @JsonProperty("branchId") String branchId) {}

    /** One catalog record as exported by the old system. */
    public record CatalogRecord(
            @JsonProperty("record_number") long recordNumber,
            @JsonProperty("title") String title,
            @JsonProperty("refers_to_record_number") Long refersToRecordNumber) {}

    /** One export page as read; `last` marks the final page (possibly empty). */
    public record PageBatch(
            @JsonProperty("branchId") String branchId,
            @JsonProperty("pageIndex") long pageIndex,
            @JsonProperty("last") boolean last,
            @JsonProperty("records") List<CatalogRecord> records) {}

    /** Reader input: the cursor of the page to fetch next (null for the first page). */
    public record ReadWork(
            @JsonProperty("branchId") String branchId,
            @JsonProperty("cursor") String cursor,
            @JsonProperty("pageIndex") long pageIndex) {}

    /** Writer input: the records of one page that are still to be written, in order. */
    public record WriteWork(
            @JsonProperty("branchId") String branchId,
            @JsonProperty("pageIndex") long pageIndex,
            @JsonProperty("last") boolean last,
            @JsonProperty("remaining") List<CatalogRecord> remaining) {}

    /** Completion output of a migration. */
    public record MigrationReport(
            @JsonProperty("migrationNumber") long migrationNumber,
            @JsonProperty("branchId") String branchId,
            @JsonProperty("recordsRead") long recordsRead,
            @JsonProperty("recordsWritten") long recordsWritten) {}
}
